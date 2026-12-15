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
    // Capture original layer objects before adding artwork; template layers may share names.
    function indexLayers(container, map) {
        for (var i = 0; i < container.layers.length; i++) {
            var layer = container.layers[i];
            map[layer.id] = layer;
            if (layer.typename == "LayerSet") indexLayers(layer, map);
        }
    }
    function reveal(layer) {
        if (layer.parent.typename == "LayerSet") reveal(layer.parent);
        layer.visible = true;
    }
    function unlock(layer) {
        if (layer.typename == "ArtLayer" && layer.isBackgroundLayer) layer.isBackgroundLayer = false;
        if (layer.allLocked) layer.allLocked = false;
    }
    // Work only on the private copy. Retain the target groups and their masked ancestors.
    function prune(container, keep) {
        for (var i = container.layers.length - 1; i >= 0; i--) {
            var item = container.layers[i];
            if (!originals[item.id]) continue;
            var retain = keep[item.id];
            unlock(item);
            if (!retain) item.remove();
            else if (item.typename == "LayerSet") prune(item, keep);
        }
    }
    try {
        var doc, initial = null, originals = {}, hideForInk = [];
        if (spec.existing) {
            doc = opened(spec.work + "/draft.psd");
            png(doc, "effect.png");
            indexLayers(doc, originals);
            for (var j = 0; j < spec.hideForInk.length; j++) originals[spec.hideForInk[j]].visible = false;
            png(doc, "ink.png");
            if (spec.hollow) {
                var whiteSource = doc.channels.getByName(spec.whiteChannel);
                doc.activeChannels = [whiteSource];
                doc.selection.selectAll();
                doc.selection.copy();
                var plate = app.documents.add(doc.width, doc.height, doc.resolution, "White ink", NewDocumentMode.GRAYSCALE);
                owned.push(plate);
                plate.paste();
                plate.saveAs(File(spec.work + "/white.png"), new PNGSaveOptions(), true, Extension.LOWERCASE);
                plate.close(SaveOptions.DONOTSAVECHANGES);
                app.activeDocument = doc;
            }
            log("ps-ok", String(doc.resolution));
            return;
        }
        var keep = {};
        if (spec.template) {
            // This path is a task-local input copy. Save the artwork to a separate PSD.
            doc = opened(spec.template);
            if (Math.round(doc.width.as("px")) != spec.size[0] || Math.round(doc.height.as("px")) != spec.size[1]) throw Error("Template size mismatch");
            if (doc.mode != DocumentMode.RGB && doc.mode != DocumentMode.CMYK) throw Error("Unsupported template color mode");
            doc.activeChannels = doc.componentChannels;
            indexLayers(doc, originals);
            for (var t = 0; t < spec.groups.length; t++) {
                var gid = spec.groups[t].templateGroupId;
                if (!gid) continue;
                var target = originals[gid];
                if (!target || target.typename != "LayerSet") throw Error("Template layer group missing");
                while (target.typename == "LayerSet") {
                    keep[target.id] = true;
                    target = target.parent;
                }
            }
            // A temporary root layer keeps even a single locked background removable.
            initial = doc.artLayers.add();
            initial.name = "__dispatch_empty_canvas__";
            if (initial.parent.typename != "Document") initial.move(doc.layers[0], ElementPlacement.PLACEBEFORE);
            prune(doc, keep);
            for (var id in keep) if (keep.hasOwnProperty(id)) reveal(originals[id]);
            doc.activeLayer = initial;
        } else {
            doc = app.documents.add(spec.size[0], spec.size[1], 300, "Dispatch artwork", NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, BitsPerChannelType.EIGHT, "sRGB IEC61966-2.1");
            owned.push(doc);
            initial = doc.activeLayer;
            initial.name = "__dispatch_empty_canvas__";
        }
        if (spec.hollow && spec.preview) {
            var substrate = place(doc, spec.preview, "底材预览_不印刷", null, 0, 0);
            // Template artwork is nested. A root-level preview above it hides the entire print.
            var bottom = doc.layers[doc.layers.length - 1];
            if (bottom.id != substrate.id) {
                var lockedBackground = bottom.typename == "ArtLayer" && bottom.isBackgroundLayer;
                substrate.move(bottom, lockedBackground ? ElementPlacement.PLACEBEFORE : ElementPlacement.PLACEAFTER);
            }
            hideForInk.push(substrate.id);
        }
        for (var i = 0; i < spec.groups.length; i++) {
            var s = spec.groups[i], parent = s.templateGroupId ? originals[s.templateGroupId] : doc;
            if (!parent || (parent != doc && parent.typename != "LayerSet")) throw Error("Template layer group missing");
            var group = parent;
            if (!s.templateGroupId) {
                group = doc.layerSets.add();
                group.name = s.name;
            }
            if (s.bg) hideForInk.push(place(doc, s.bg, "底色", group, s.left, s.top).id);
            for (var n = 0; n < s.layers.length; n++) {
                var layer = s.layers[n];
                place(doc, layer.path, layer.name, group, layer.x, layer.y);
            }
        }
        // The first paste can reuse the transparent document's initial layer.
        if (initial && initial.name == "__dispatch_empty_canvas__") {
            var initialBounds = initial.bounds;
            if (initialBounds[0].as("px") == initialBounds[2].as("px")) initial.remove();
        }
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
        var reopened = {};
        indexLayers(doc, reopened);
        for (var h = 0; h < hideForInk.length; h++) reopened[hideForInk[h]].visible = false;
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
