import MagicString from 'magic-string';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse, parseFragment } from 'parse5';
import { normalizePath } from 'vite';

const PLUGIN_NAME = 'vite-plugin-rjs';

export function rjsPlugin(userConfig) {

    const ID_PREFIX = "\0r-js\0";

    let root = '';
    let env;

    const tag = userConfig?.tag === '#comment' ? userConfig.tag : 'embed';

    const extracted = new Map();
    const resolvedPathMap = new Map();

    const embedCache = new Map();
    const viewPaths = new Set();

    const logWarning = (msg) => {
        console.warn('\x1b[33m[' + PLUGIN_NAME + '] ' + msg + '\x1b[0m');
    }

    const pathHash = (path) => {
        return crypto.createHash('blake2s256').update(path).digest().subarray(0, 12).toString('hex');
    }

    const isInsideRoot = (file) => {
        const rel = path.relative(root, file);
        return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
    }

    function addViewsEntryPoints(viteConfig) {

        viewPaths.clear();
        extracted.clear();
        resolvedPathMap.clear()

        /** @type {String|Array<string>|null} */
        const views = userConfig?.views || null
        if (!views) return;

        const root = viteConfig.root ? path.resolve(viteConfig.root) : process.cwd();
        const existingInput = viteConfig.build?.rollupOptions?.input;

        const baseInput =
            !existingInput && !viteConfig.build?.lib
                ? { main: path.resolve(root, 'index.html') }
                : typeof existingInput === 'string'
                    ? { main: path.resolve(root, existingInput) }
                    : Array.isArray(existingInput)
                        ? Object.fromEntries(
                            existingInput.map((file) => [path.parse(file).name, path.resolve(root, file)])
                        )
                        : { ...existingInput };

        const matchedFiles = fs.globSync(views, { cwd: root });

        const extraEntries = {};
        for (const file of matchedFiles) {
            // Use relative path without extension (e.g., "src/workers/sync") to prevent name collisions
            const relPath = path.relative(root, path.resolve(root, file));
            const parsed = path.parse(relPath);
            const entryName = parsed.dir ? `${parsed.dir}/${parsed.name}` : parsed.name;

            const viewPath = normalizePath(path.resolve(root, file));

            extraEntries[entryName] = viewPath;
            viewPaths.add(viewPath);
        }

        return {
            build: {
                rollupOptions: {
                    input: {
                        ...baseInput,
                        ...extraEntries,
                    },
                },
            },
        };
    }

    // used in dev mode
    /** @type {String[]|undefined} */
    let normalizedViews
    function isFileInViews(file) {
        if (!normalizedViews) {
            return false
        }
        for (let i = 0; i < normalizedViews.length; i++) {
            const v = normalizedViews[i];
            if (file === v || path.matchesGlob(file, v)) {
                return true
            }
        }
    }

    function handler(html, ctx, includeRoot) {

        if (!isInsideRoot(ctx.filename) ||
            (includeRoot && !isInsideRoot(includeRoot))) {
            logWarning(`out of root paths not implemented yet, ctx.filename: ${ctx.filename}, includeRoot: ${includeRoot}`);
            return html;
        }

        const isBuild = ctx.server === undefined;

        const key = ctx.filename;

        const absDirName = path.dirname(key);

        let subRequest = true
        if (!includeRoot) {
            includeRoot = absDirName
            subRequest = false
        }

        const isView = isBuild
            ? viewPaths.has(key)
            : isFileInViews(key)

        // relative to root ( path are normalized to '.' ), need for emitFile
        const relDirName = normalizePath(path.relative(root, absDirName));
        const relIncludeRoot = normalizePath(path.relative(root, includeRoot));

        const s = new MagicString(html);
        const document = subRequest || isView
            // inner template or view
            ? parseFragment(html, { sourceCodeLocationInfo: true })
            // regular entry point
            : parse(html, { sourceCodeLocationInfo: true });

        // we only allow one top level script per view
        let viewScriptCount = 0;
        function walk(node, templateId) {

            if (node.childNodes) {

                for (let i = 0, l = node.childNodes.length; i < l; i++) {
                    const child = node.childNodes[i];

                    if (child.sourceCodeLocation) {

                        if (child.nodeName === 'script' &&
                            child.sourceCodeLocation.startTag &&
                            child.sourceCodeLocation.endTag
                        ) {

                            let _templateId = templateId

                            if (!_templateId) {
                                if (isView && viewScriptCount === 0 &&
                                    child.parentNode?.nodeName === '#document-fragment'
                                ) {
                                    // top level script tag in a view file
                                    viewScriptCount++;
                                    _templateId = 'view_' + pathHash(key)
                                } else {
                                    continue;
                                }
                            }

                            const attrs = Object.fromEntries(
                                (child.attrs || []).map((a) => [a.name, a.value])
                            );

                            if (attrs.type === 'module') {

                                if (!isBuild) {
                                    if (isView || relIncludeRoot !== '.') {
                                        // suppress warnings or transformations
                                        const str = ' vite-ignore' +
                                            // top level script in a view can have data-origin 
                                            (isView && relIncludeRoot !== '.'
                                                ? (' data-origin="/' + relIncludeRoot.trim().replace(/"/g, '&quot;') + '"')
                                                : '')

                                        const { startOffset } = child.sourceCodeLocation.startTag;
                                        s.appendLeft(
                                            // startOffset + 1 + child.tagName.length,
                                            startOffset + 7, // '<script'
                                            str
                                        );
                                    }
                                    continue
                                }

                                const map = extracted.get(key)
                                    ?? extracted.set(key, new Map()).get(key)

                                let content = ''
                                let resolvedPath = ''
                                let refId = null

                                if (attrs.src) {

                                    const src = attrs.src.replace(/%(\w+)%/g, (match, key) => {
                                        return key in env ? String(env[key]) : match;
                                    })

                                    resolvedPath = normalizePath(src.startsWith('/')
                                        ? path.join(root, src)
                                        : path.resolve(includeRoot, src)
                                    );

                                    const templateIdRef = resolvedPathMap.get(resolvedPath)
                                    if (templateIdRef) {
                                        refId = ID_PREFIX + templateIdRef
                                        resolvedPath = ''
                                    } else {
                                        resolvedPathMap.set(resolvedPath, _templateId)
                                    }

                                } else {
                                    // inline script
                                    content = s.slice(
                                        child.sourceCodeLocation.startTag.endOffset,
                                        child.sourceCodeLocation.endTag.startOffset
                                    );
                                }

                                map.set(_templateId, {
                                    path: resolvedPath,
                                    content: content,
                                    code: null,
                                    refId: refId,
                                    // we need this for correct import paths
                                    // because we relative to the html file
                                    emitFn: relDirName === '.'
                                        ? _templateId + '.js'
                                        : relDirName + '/' + _templateId + '.js'
                                })

                                // Remove the <script> node
                                const { startOffset, endOffset } = child.sourceCodeLocation;
                                s.remove(startOffset, endOffset);
                                continue
                            }
                        } else if (child.nodeName === tag) {
                            let pathStr
                            if (tag === 'embed') {
                                const attrs = Object.fromEntries(
                                    (child.attrs || []).map((a) => [a.name, a.value])
                                );
                                if (attrs.src && (attrs.type === 'text/rjs' || attrs.type === 'text/r-js')) {
                                    pathStr = attrs.src.replace(/%(\w+)%/g, (match, key) => {
                                        return key in env ? String(env[key]) : match;
                                    })
                                }
                            } else if (child.data && child.data.length < 256 && child.data[0] === '#') {
                                // html/nginx ssi #comment
                                const match = child.data.match(/^#\s*include\s+(?:virtual|file)\s*=\s*(["'])(.*?)\1/)
                                if (match && match[2]) {
                                    pathStr = match[2].replace(/%(\w+)%/g, (match, key) => {
                                        return key in env ? String(env[key]) : match;
                                    })
                                }
                            }

                            if (pathStr && pathStr.endsWith('.html')) {

                                const filePath = normalizePath(pathStr.startsWith('/')
                                    // relative to project root    
                                    ? path.resolve(root, pathStr.replace(/^\//, ''))
                                    // relative to includeRoot
                                    : path.resolve(includeRoot, pathStr)
                                );

                                if (!isBuild && embedCache.has(filePath)) {

                                    const cachedRawHtml = embedCache.get(filePath)
                                    if (cachedRawHtml) {
                                        const { startOffset, endOffset } = child.sourceCodeLocation;
                                        s.overwrite(
                                            startOffset,
                                            endOffset,
                                            handler(cachedRawHtml, ctx, path.dirname(filePath))
                                        )
                                        continue;
                                    }
                                }

                                if (fs.existsSync(filePath)) {
                                    const resolvedDirname = path.dirname(filePath)

                                    const rawHtml = fs.readFileSync(filePath, 'utf8')
                                    if (!isBuild && !embedCache.get(filePath)) {
                                        embedCache.set(filePath, rawHtml);
                                        ctx.server.watcher.add(filePath);
                                    }

                                    const { startOffset, endOffset } = child.sourceCodeLocation;
                                    s.overwrite(startOffset, endOffset, handler(
                                        rawHtml, ctx, resolvedDirname
                                    ));
                                } else {
                                    logWarning('include file ' + filePath + ' not found for path ' + pathStr);
                                }
                            }
                        }
                    }

                    let nextTemplateId
                    if (child.attrs && child.nodeName === 'template' && child.sourceCodeLocation?.startTag) {
                        for (let i = 0; i < child.attrs.length; i++) {
                            if (child.attrs[i].name === 'id') {
                                nextTemplateId = child.attrs[i].value

                                // we need to set data-from if includeRoot is different from root
                                if (!isBuild && relIncludeRoot !== '.') {
                                    const { startOffset } = child.sourceCodeLocation.startTag;

                                    s.appendLeft(
                                        // startOffset + 1 + child.tagName.length,
                                        startOffset + 9, // '<template'
                                        ' data-origin="/' + relIncludeRoot.trim().replace(/"/g, '&quot;') + '"'
                                    );
                                }
                                break
                            }
                        }
                    }

                    // parse5 stores <template> children inside child.content
                    if (child.content) {
                        walk(child.content, nextTemplateId);
                    }
                    walk(child, nextTemplateId);
                }
            }
        }

        walk(document);

        return s.hasChanged() ? s.toString() : html;
    }

    return [
        {
            name: PLUGIN_NAME + ':pre',
            enforce: 'pre',
            apply: 'build',

            config(viteConfig) {
                return addViewsEntryPoints(viteConfig)
            },

            configResolved(config) {
                root = config.root;
                env = config.env || {};
            },

            transformIndexHtml: { order: 'pre', handler },

            /**
             * @param {string} id
             */
            resolveId(id) {

                // we only use this hook for inline scripts 

                if (id.startsWith("r-js\0")) {

                    const [key, templateId] = id.substring(5).split("\0")

                    // importer is key
                    const map = extracted.get(key);
                    if (!map) return;

                    const data = map.get(templateId);
                    if (!data) return;

                    if (data.content !== '') {
                        // this is a (virtual) id for load(id)
                        return "\0" + id
                    }
                }

            },

            /**
             * @param {string} id
             */
            load(id) {

                // we only use this hook for inline scripts 

                if (id.startsWith(ID_PREFIX)) {

                    const [key, templateId] = id.substring(6).split("\0")

                    const map = extracted.get(key);
                    if (!map) return;

                    const data = map.get(templateId);

                    if (!data ||
                        // we do not process linked templates here
                        (data.refId && data.refId?.startsWith(ID_PREFIX))) {
                        return;
                    }

                    return data.content
                }
            },

            moduleParsed(moduleInfo) {

                if (moduleInfo.id.indexOf('.html') === -1) {
                    return;
                }

                const key = normalizePath(moduleInfo.id.split('?')[0]);

                const map = extracted.get(key);
                if (!map) return;

                for (const [templateId, data] of map.entries()) {

                    if (!data.refId) {

                        if (data.content) {

                            data.refId = this.emitFile({
                                type: 'chunk',
                                // this id is passed to resolveId
                                id: 'r-js\0' + key + '\0' + templateId,
                                fileName: data.emitFn,
                                preserveSignature: 'strict',
                            });

                        } else if (data.path) {

                            data.refId = this.emitFile({
                                type: 'chunk',
                                id: data.path,
                                fileName: data.emitFn,
                                preserveSignature: 'strict'
                            });
                        }
                    } // else already processed or linked node
                }
            },

            generateBundle(_, bundle) {

                for (const map of extracted.values()) {
                    for (const data of map.values()) {

                        if (data.code !== null || !data.refId || data.refId?.startsWith(ID_PREFIX)) {
                            // already processed or linked
                            continue;
                        }
                        const fileName = this.getFileName(data.refId);
                        const chunk = bundle[fileName];
                        if (chunk) {
                            data.code = chunk.code
                            delete bundle[fileName]
                        }
                    }
                }
            },
        },

        {
            name: PLUGIN_NAME + ':post',
            enforce: 'post',
            apply: 'build',

            configResolved(config) {
                root = config.root;
                env = config.env || {};
            },

            transformIndexHtml: {
                order: 'post',
                handler(html, ctx) {

                    const key = normalizePath(ctx.filename)

                    const templateIdMap = extracted.get(key)

                    if (!templateIdMap) {
                        return
                    }

                    extracted.delete(key)

                    const s = new MagicString(html);
                    const document = parse(html, { sourceCodeLocationInfo: true });

                    if (viewPaths.has(key)) {
                        const viewTemplateId = 'view_' + pathHash(key);
                        const entry = templateIdMap.get(viewTemplateId);
                        if (entry && entry.code) {
                            s.prepend('<script type="module">' + entry.code + '</script>');
                            templateIdMap.delete(viewTemplateId);
                        }
                        viewPaths.delete(key);
                    }

                    function walk(node) {

                        if (node.sourceCodeLocation?.startTag) {

                            if (node.nodeName === 'template') {
                                const id = node.attrs?.find((a) => a.name === 'id')?.value;
                                let entry = id && templateIdMap.get(id);

                                if (entry?.refId?.startsWith(ID_PREFIX)) {
                                    // linked data, 6 === ID_PREFIX.length
                                    entry = templateIdMap.get(entry.refId.substring(6))
                                }

                                if (entry?.code) {
                                    const insertPos = node.sourceCodeLocation.startTag.endOffset;
                                    s.appendLeft(insertPos, '<script type="module">' + entry.code + '</script>');
                                }
                            }
                        }

                        if (node.content) walk(node.content);
                        if (node.childNodes) {
                            for (const child of node.childNodes) {
                                walk(child);
                            }
                        }
                    }

                    walk(document);

                    return s.toString()
                }
            },
        },

        // ---------- this only runs on dev to inject includes (no other transforms are made) --------- 
        {
            name: PLUGIN_NAME + ':pre:dev',
            enforce: 'pre',
            apply: 'serve',

            configResolved(config) {
                root = config.root;
                env = config.env || {};

                /** @type {String|Array<string>|undefined} */
                const views = userConfig?.views
                if (views) {
                    normalizedViews = (Array.isArray(views) ? views : [views])
                        .map((pattern) =>
                            normalizePath(path.resolve(root, pattern))
                        );
                }

            },

            transformIndexHtml: { order: 'pre', handler },

            handleHotUpdate({ file, server }) {
                const _file = normalizePath(file);
                if (embedCache.has(_file)) {
                    embedCache.set(_file, null);
                    server.ws.send({ type: 'full-reload', path: '*' });
                    return []; // Prevent Vite from attempting standard JS module HMR
                } else if (normalizedViews) {

                    for (let i = 0; i < normalizedViews.length; i++) {
                        const v = normalizedViews[i];
                        if (_file === v || path.matchesGlob(_file, v)) {
                            // a view file changed
                            server.ws.send({ type: 'full-reload', path: '*' });
                            return [];
                        }
                    }
                }
            },
        },

        {
            name: PLUGIN_NAME + ':post:dev',
            enforce: 'post',
            apply: 'serve',

            transformIndexHtml: {
                order: 'post',
                handler(html, ctx) {
                    if (normalizedViews) {
                        const key = normalizePath(ctx.filename)
                        for (let i = 0; i < normalizedViews.length; i++) {
                            const v = normalizedViews[i];
                            if (key === v || path.matchesGlob(key, v)) {
                                // we must takeout /@vite/client script from views
                                return html.replace(/<script type="module" src="[^"]*\/@vite\/client"><\/script>\s*/i, '');
                            }
                        }
                    }
                }
            },
        },
    ];
}

export default rjsPlugin;