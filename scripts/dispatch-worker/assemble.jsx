// Trusted data-only Photoshop assembly. The worker prepends a JSON specification.
(function () {
    // A document may have opened between the COM probe and starting this script.
    if (spec.protectOpenDocuments && app.documents.length) {
        log("ps-busy", "busy");
        return;
    }
    var oldUnits = app.preferences.rulerUnits;
    var oldDialogs = app.displayDialogs;
    var owned = [];
    var previous = app.documents.length ? app.activeDocument : null;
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
        if (spec.cmykControl && (filename == "control-proof.png" || filename == "ink.png")) {
            // Avoid independent dithering on the 16-to-8 bit conversions. Keep the PSD untouched.
            copy.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, false);
            if (copy.mode != DocumentMode.RGB || copy.bitsPerChannel != BitsPerChannelType.SIXTEEN) throw Error("Expected 16-bit RGB proof");
        } else {
            if (copy.mode != DocumentMode.RGB) copy.changeMode(ChangeMode.RGB);
            if (copy.bitsPerChannel != BitsPerChannelType.EIGHT) copy.bitsPerChannel = BitsPerChannelType.EIGHT;
            copy.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, false);
        }
        copy.saveAs(File(spec.work + "/" + filename), new PNGSaveOptions(), true, Extension.LOWERCASE);
        copy.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = doc;
    }
    function exportWhite(doc, channelName, filename) {
        var whiteSource = doc.channels.getByName(channelName);
        doc.activeChannels = [whiteSource];
        doc.selection.selectAll();
        doc.selection.copy();
        var plate = app.documents.add(doc.width, doc.height, doc.resolution, "White ink", NewDocumentMode.GRAYSCALE);
        owned.push(plate);
        plate.paste();
        plate.saveAs(File(spec.work + "/" + filename), new PNGSaveOptions(), true, Extension.LOWERCASE);
        plate.close(SaveOptions.DONOTSAVECHANGES);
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
    function findGroup(container, path) {
        for (var n = 0; n < path.length; n++) {
            var match = null;
            for (var i = 0; i < container.layerSets.length; i++) {
                var group = container.layerSets[i];
                if (group.name !== path[n]) continue;
                if (match) throw Error("Ambiguous template group path");
                match = group;
            }
            if (!match) throw Error("Template group path missing");
            container = match;
        }
        return container;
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
    // The press template is an internal working file. Render each side of the
    // background switch in Photoshop so masks, clipping and positions survive.
    function twoLayerCopy(source, ids, whiteName) {
        function mergeVisible(copy) {
            // Even a single visible nested pixel layer must be rendered with
            // its parent masks, not duplicated as the active source layer.
            var empty = copy.artLayers.add();
            if (empty.parent.typename != "Document") empty.move(copy.layers[0], ElementPlacement.PLACEBEFORE);
            copy.mergeVisibleLayers();
            unlock(copy.activeLayer);
            return copy.activeLayer;
        }
        function isolate(parent) {
            for (var i = 0; i < parent.layers.length; i++) {
                var layer = parent.layers[i];
                if (bases[layer.id]) layer.visible = true;
                else if (ancestors[layer.id]) isolate(layer);
                else layer.visible = false;
            }
        }
        function transfer(from, name) {
            app.activeDocument = from;
            var layer = from.activeLayer.duplicate(source, ElementPlacement.PLACEATBEGINNING);
            from.close(SaveOptions.DONOTSAVECHANGES);
            app.activeDocument = source;
            layer.name = name;
            layer.visible = true;
            return layer;
        }
        var nodes = {}, bases = {}, ancestors = {};
        source.selection.deselect();
        source.activeChannels = source.componentChannels;
        indexLayers(source, nodes);
        for (var i = 0; i < ids.length; i++) {
            var target = nodes[ids[i]];
            bases[target.id] = true;
            while (target.parent.typename == "LayerSet") {
                target = target.parent;
                ancestors[target.id] = true;
            }
        }
        // A hollow substrate is already a single root pixel layer. Preserve it
        // directly, without merging it with the active white-channel preview.
        var direct = ids.length == 1 && nodes[ids[0]].typename == "ArtLayer" &&
            nodes[ids[0]].parent.typename == "Document" && nodes[ids[0]].kind == LayerKind.NORMAL;
        var art, base, retained = {}, names = spec.deliveryLayers || ["元素"];
        if (spec.deliveryLayers) {
            // These are the new pixel layers, not samples from the template. The
            // worker compares both reopened composites before accepting this copy.
            base = ids.length ? nodes[ids[0]] : source.artLayers.add();
            unlock(base);
            if (base.parent.typename != "Document") base.move(source.layers[0], ElementPlacement.PLACEBEFORE);
            for (var k = 0; k < printIds.length; k++) {
                art = nodes[printIds[k]];
                if (!art || art.name != names[k]) throw Error("Missing requested layer");
                art.move(source.layers[0], ElementPlacement.PLACEBEFORE);
                retained[art.id] = true;
            }
        } else if (ids.length && !direct) {
            var artwork = source.duplicate("Artwork");
            mergeVisible(artwork);
            app.activeDocument = source;
            isolate(source);
            base = mergeVisible(source);
            art = transfer(artwork, "元素");
        } else {
            // Merge in place with the substrate still hidden. Keep the
            // original white channel and avoid copying between alpha documents.
            art = mergeVisible(source);
            base = direct ? nodes[ids[0]] : source.artLayers.add();
        }
        unlock(base);
        base.visible = true;
        if (!spec.deliveryLayers) art.name = "元素";
        if (source.layers[0].id != art.id) art.move(source.layers[0], ElementPlacement.PLACEBEFORE);
        base.name = "底色";
        for (var n = source.layers.length - 1; n >= 0; n--) {
            var item = source.layers[n];
            if (item.id == base.id || item.id == art.id || retained[item.id]) continue;
            unlock(item);
            item.remove();
        }
        base.visible = !spec.hollow;
        var out = spec.work + "/two-layer.psd";
        var save = new PhotoshopSaveOptions();
        save.layers = true; save.alphaChannels = true; save.embedColorProfile = true;
        source.saveAs(File(out), save, true, Extension.LOWERCASE);
        source.close(SaveOptions.DONOTSAVECHANGES);
        var proof = opened(out);
        var bottom = proof.layers[names.length];
        if (proof.layers.length != names.length + 1 || bottom.name != "底色" || bottom.allLocked || bottom.isBackgroundLayer)
            throw Error("Unexpected delivery layers");
        for (var j = 0; j < names.length; j++) {
            var actual = proof.layers[names.length - j - 1];
            if (actual.name != names[j] || actual.allLocked || !actual.visible) throw Error("Unexpected print layer");
        }
        bottom.visible = true;
        png(proof, "two-effect.png");
        bottom.visible = false;
        png(proof, "two-ink.png");
        if (spec.hollow) exportWhite(proof, whiteName, "two-white.png");
        return proof;
    }
    var templateStage = "";
    try {
        app.preferences.rulerUnits = Units.PIXELS;
        app.displayDialogs = DialogModes.NO;
        var doc, initial = null, originals = {}, hideForInk = [], printIds = [];
        if (spec.existing) {
            if (spec.replaceBaseRGB || spec.layerEdit) {
                doc = opened(spec.work + "/prior.psd");
                var rgb = spec.replaceBaseRGB, edit = spec.layerEdit;
                var substrate = doc.layers[doc.layers.length - 1];
                if (spec.hollow || spec.twoLayers || substrate.id != spec.hideForInk[0] ||
                    substrate.name != "底色" || substrate.isBackgroundLayer || substrate.allLocked ||
                    (spec.deliveryPair && (doc.layers.length != 2 || doc.layers[0].name != "元素" ||
                    doc.layers[0].allLocked))) throw Error("Unexpected base layer");
                doc.activeChannels = doc.componentChannels;
                if (edit) {
                    var targetLayer = doc.layers[edit.index];
                    if (rgb || targetLayer.id != edit.id || targetLayer.name != edit.name || !targetLayer.visible ||
                        targetLayer.id == substrate.id || targetLayer.allLocked || targetLayer.kind != LayerKind.NORMAL)
                        throw Error("Unexpected artwork layer");
                    doc.activeLayer = targetLayer;
                    doc.selection.deselect();
                    if (edit.kind == "move") targetLayer.translate(UnitValue(edit.dx,"px"), UnitValue(edit.dy,"px"));
                    else if (edit.kind == "scale") targetLayer.resize(edit.percent, edit.percent, AnchorPosition.MIDDLECENTER);
                    else if (edit.kind == "hide") targetLayer.visible = false;
                    else throw Error("Unknown layer edit");
                } else {
                    if (!spec.deliveryPair || rgb.length != 3) throw Error("Unexpected base color");
                    doc.activeLayer = substrate;
                    var color = new SolidColor();
                    color.rgb.red = rgb[0]; color.rgb.green = rgb[1]; color.rgb.blue = rgb[2];
                    doc.selection.selectAll();
                    doc.selection.fill(color, ColorBlendMode.NORMAL, 100, false);
                    doc.selection.deselect();
                }
                var options = new PhotoshopSaveOptions();
                options.layers = true; options.embedColorProfile = true;
                doc.saveAs(File(spec.work + "/draft.psd"), options, true, Extension.LOWERCASE);
                doc.close(SaveOptions.DONOTSAVECHANGES);
            }
            doc = opened(spec.work + "/draft.psd");
            indexLayers(doc, originals);
            if (spec.deliveryPair) originals[spec.hideForInk[0]].visible = true;
            png(doc, "effect.png");
            for (var j = 0; j < spec.hideForInk.length; j++) originals[spec.hideForInk[j]].visible = false;
            png(doc, "ink.png");
            if (spec.hollow) exportWhite(doc, spec.whiteChannel, "white.png");
            if (spec.twoLayers) doc = twoLayerCopy(doc, spec.hideForInk, spec.whiteChannel);
            log("ps-ok", String(doc.resolution));
            return;
        }
        var keep = {};
        if (spec.template) {
            // This path is a task-local input copy. Save the artwork to a separate PSD.
            templateStage = "template-open";
            doc = opened(spec.template);
            if (spec.deliveryPpi) {
                // Resize only the private template, before placing any order artwork.
                doc.resizeCanvas(UnitValue(spec.size[0], "px"), UnitValue(spec.size[1], "px"), AnchorPosition.TOPLEFT);
                doc.resizeImage(undefined, undefined, spec.deliveryPpi, ResampleMethod.NONE);
            }
            if (Math.round(doc.width.as("px")) != spec.size[0] || Math.round(doc.height.as("px")) != spec.size[1]) throw Error("Template size mismatch");
            if (doc.mode != DocumentMode.RGB && doc.mode != DocumentMode.CMYK) throw Error("Unsupported template color mode");
            templateStage = "template-map";
            doc.activeChannels = doc.componentChannels;
            indexLayers(doc, originals);
            for (var t = 0; t < spec.groups.length; t++) {
                var gid = spec.groups[t].templateGroupId;
                if (!gid) continue;
                var pathRef = spec.groups[t].templateGroupPath;
                var target = pathRef ? findGroup(doc, pathRef) : originals[gid];
                if (!target || target.typename != "LayerSet") throw Error("Template layer group missing");
                if (pathRef) spec.groups[t].templateGroupId = target.id;
                while (target.typename == "LayerSet") {
                    keep[target.id] = true;
                    target = target.parent;
                }
            }
            // A temporary root layer keeps even a single locked background removable.
            templateStage = "template-prune";
            initial = doc.artLayers.add();
            initial.name = "__dispatch_empty_canvas__";
            if (initial.parent.typename != "Document") initial.move(doc.layers[0], ElementPlacement.PLACEBEFORE);
            prune(doc, keep);
            for (var id in keep) if (keep.hasOwnProperty(id)) reveal(originals[id]);
            doc.activeLayer = initial;
            if (spec.cmykControl) {
                // Independent flat proof through the same template profile, without artwork groups or masks.
                var control = doc.duplicate();
                owned.push(control);
                var emptyControl = control.activeLayer;
                for (var ci = control.layers.length - 1; ci >= 0; ci--) {
                    if (control.layers[ci].id != emptyControl.id) control.layers[ci].remove();
                }
                place(control, spec.cmykControl.path, "control", null, spec.cmykControl.x, spec.cmykControl.y);
                png(control, "control-proof.png");
                control.close(SaveOptions.DONOTSAVECHANGES);
                app.activeDocument = doc;
            }
            if (spec.emptyCanvasSRGB) {
                templateStage = "template-profile";
                if (doc.layers.length != 1 || doc.activeLayer.id != initial.id || doc.mode != DocumentMode.RGB ||
                    doc.bitsPerChannel != BitsPerChannelType.EIGHT) throw Error("Expected empty RGB canvas");
                for (var ch = 0; ch < doc.channels.length; ch++) {
                    if (doc.channels[ch].kind == ChannelType.SPOTCOLOR) throw Error("Unexpected spot color");
                }
                doc.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, false);
                initial = doc.activeLayer;
            }
        } else {
            doc = app.documents.add(spec.size[0], spec.size[1], 300, "Dispatch artwork", NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, BitsPerChannelType.EIGHT, "sRGB IEC61966-2.1");
            owned.push(doc);
            initial = doc.activeLayer;
            initial.name = "__dispatch_empty_canvas__";
        }
        if (spec.template) templateStage = "template-place";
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
                printIds.push(place(doc, layer.path, layer.name, group, layer.x, layer.y).id);
            }
        }
        // The first paste can reuse the transparent document's initial layer.
        if (initial && initial.name == "__dispatch_empty_canvas__") {
            var initialBounds = initial.bounds;
            if (initialBounds[0].as("px") == initialBounds[2].as("px")) initial.remove();
        }
        var whiteName = "白墨参考_白印黑空";
        if (spec.white) {
            var white = opened(spec.white);
            white.selection.selectAll(); white.selection.copy();
            white.close(SaveOptions.DONOTSAVECHANGES);
            app.activeDocument = doc;
            var channel = null;
            for (var c = 0; c < doc.channels.length; c++) {
                var current = doc.channels[c];
                if (current.name !== whiteName) continue;
                if (channel || current.kind == ChannelType.COMPONENT || current.kind == ChannelType.SPOTCOLOR)
                    throw Error("Ambiguous template white ink channel");
                channel = current;
            }
            if (!channel) {
                channel = doc.channels.add();
                channel.name = whiteName;
            }
            doc.activeChannels = [channel];
            executeAction(charIDToTypeID("past"), undefined, DialogModes.NO);
            doc.selection.deselect();
            doc.activeChannels = doc.componentChannels;
        }
        if (spec.template) templateStage = "template-save";
        var path = spec.work + "/draft.psd";
        var options = new PhotoshopSaveOptions();
        options.layers = true; options.alphaChannels = true; options.embedColorProfile = true;
        doc.saveAs(File(path), options, true, Extension.LOWERCASE);
        doc.close(SaveOptions.DONOTSAVECHANGES);
        if (spec.template) templateStage = "template-reopen";
        doc = opened(path);
        png(doc, "effect.png");
        var reopened = {};
        indexLayers(doc, reopened);
        for (var h = 0; h < hideForInk.length; h++) reopened[hideForInk[h]].visible = false;
        png(doc, "ink.png");
        if (spec.white) exportWhite(doc, whiteName, "white-reopened.png");
        if (spec.twoLayers) doc = twoLayerCopy(doc, hideForInk, whiteName);
        log("ps-ok", String(doc.resolution));
    } catch (error) {
        log("ps-error.txt", (templateStage ? templateStage + "\n" : "") + error.message + " (line " + error.line + ")");
    } finally {
        for (var k = owned.length - 1; k >= 0; k--) {
            try { owned[k].close(SaveOptions.DONOTSAVECHANGES); } catch (ignore) {}
        }
        if (previous) { try { app.activeDocument = previous; } catch (ignore) {} }
        try { app.preferences.rulerUnits = oldUnits; }
        finally { app.displayDialogs = oldDialogs; }
    }
})();
