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
    function draw(doc,group,s) {
        var id=stringIDToTypeID, color=new SolidColor(), pts=s.points;
        color.rgb.hexValue=s.color.substring(1);
        if (s.tool=='brush') {
            var paint=group.artLayers.add(), oldColor=app.foregroundColor;
            doc.activeLayer=paint; paint.name=s.name;
            var path=null, oldTool=app.currentTool, brushState=null;
            function setBrush(settings) {
                var d=new ActionDescriptor(), ref=new ActionReference();
                ref.putEnumerated(id('brush'),id('ordinal'),id('targetEnum'));
                d.putReference(id('null'),ref); d.putObject(id('to'),id('brush'),settings);
                executeAction(id('set'),d,DialogModes.NO);
            }
            try {
                app.currentTool='paintbrushTool'; app.foregroundColor=color;
                var ref=new ActionReference();ref.putProperty(id('property'),id('currentToolOptions'));ref.putEnumerated(id('application'),id('ordinal'),id('targetEnum'));
                var opts=executeActionGet(ref).getObjectValue(id('currentToolOptions'));
                if(opts.hasKey(id('brush')))brushState=opts.getObjectValue(id('brush'));
                var settings=new ActionDescriptor(); settings.putUnitDouble(id('diameter'),id('pixelsUnit'),s.diameter);setBrush(settings);
                var seg=new SubPathInfo(), nodes=[];
                for(var n=0;n<pts.length;n++){var p=new PathPointInfo();p.kind=PointKind.CORNERPOINT;var pos=[pts[n][0]*72/doc.resolution,pts[n][1]*72/doc.resolution];p.anchor=pos;p.leftDirection=pos;p.rightDirection=pos;nodes.push(p);}
                seg.closed=false;seg.operation=ShapeOperation.SHAPEADD;seg.entireSubPath=nodes;
                path=doc.pathItems.add('补画轨迹',[seg]);path.strokePath(ToolType.BRUSH,false);
            } finally {if(path)path.remove();if(brushState){var restore=new ActionDescriptor();restore.putUnitDouble(id('diameter'),id('pixelsUnit'),brushState.getUnitDoubleValue(id('diameter')));setBrush(restore);}app.foregroundColor=oldColor;app.currentTool=oldTool;}
            return;
        }
        doc.activeLayer=group;
        var make=new ActionDescriptor(), target=new ActionReference(), content=new ActionDescriptor(), fill=new ActionDescriptor(), rgb=new ActionDescriptor(), bounds=new ActionDescriptor();
        target.putClass(id('contentLayer'));make.putReference(id('null'),target);
        rgb.putDouble(id('red'),color.rgb.red);rgb.putDouble(id('green'),color.rgb.green);rgb.putDouble(id('blue'),color.rgb.blue);
        fill.putObject(id('color'),id('RGBColor'),rgb);content.putObject(id('type'),id('solidColorLayer'),fill);
        var names=['left','top','right','bottom'];for(var i=0;i<4;i++)bounds.putUnitDouble(id(names[i]),id('pixelsUnit'),pts[Math.floor(i/2)][i%2]);
        content.putObject(id('shape'),id(s.tool),bounds);make.putObject(id('using'),id('contentLayer'),content);
        executeAction(id('make'),make,DialogModes.NO);var shape=doc.activeLayer;shape.name=s.name;if(shape.parent.id!=group.id)shape.move(group,ElementPlacement.INSIDE);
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
        if (spec.template) {
            // This path is a task-local input copy. Save the artwork to a separate PSD.
            doc = opened(spec.template);
            if (Math.round(doc.width.as("px")) != spec.size[0] || Math.round(doc.height.as("px")) != spec.size[1]) throw Error("Template size mismatch");
            if (doc.mode != DocumentMode.RGB && doc.mode != DocumentMode.CMYK) throw Error("Unsupported template color mode");
            doc.activeChannels = doc.componentChannels;
            indexLayers(doc, originals);
            doc.activeLayer = doc.layers[0];
        } else {
            doc = app.documents.add(spec.size[0], spec.size[1], 300, "Dispatch artwork", NewDocumentMode.RGB, DocumentFill.TRANSPARENT, 1, BitsPerChannelType.EIGHT, "sRGB IEC61966-2.1");
            owned.push(doc);
            initial = doc.activeLayer;
            initial.name = "__dispatch_empty_canvas__";
        }
        if (spec.hollow && spec.preview) {
            var substrate = place(doc, spec.preview, "底材预览_不印刷", null, 0, 0);
            substrate.move(doc, ElementPlacement.PLACEATBEGINNING);
            hideForInk.push(substrate.id);
        }
        for (var i = 0; i < spec.groups.length; i++) {
            var s = spec.groups[i], parent = s.templateGroupId ? originals[s.templateGroupId] : doc;
            if (!parent || (parent != doc && parent.typename != "LayerSet")) throw Error("Template layer group missing");
            var group = parent.layerSets.add();
            group.name = s.name;
            if (s.bg) hideForInk.push(place(doc, s.bg, "底色", group, s.left, s.top).id);
            for (var n = 0; n < s.layers.length; n++) {
                var layer = s.layers[n];
                if (layer.tool) draw(doc,group,layer);
                else place(doc, layer.path, layer.name, group, layer.x, layer.y);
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
        if (spec.template) {
            // Photoshop can reveal the active template layer during a paste. Set final visibility after assembly.
            for (var id in originals) if (originals.hasOwnProperty(id)) originals[id].visible = false;
            var keep = spec.templateVisible || [];
            for (var r = 0; r < keep.length; r++) reveal(originals[keep[r]]);
            for (var g = 0; g < spec.groups.length; g++) {
                if (spec.groups[g].templateGroupId) reveal(originals[spec.groups[g].templateGroupId]);
            }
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
