import type { Plugin } from 'vite'

export interface RjsPluginOptions {
    /**
     * Glob path(s) pointing to HTML files for dynamically loaded views
     */
    views?: string | string[]

    /**
     * Template inclusion syntax:
     * - `'embed'`: `<embed type="text/rjs" src="...">`
     * - `'#comment'`: Nginx SSI style `<!--# include file="..." -->`
     * @default 'embed'
     */
    tag?: 'embed' | '#comment'
}

export default function rjsPlugin(options?: RjsPluginOptions): Plugin[]
