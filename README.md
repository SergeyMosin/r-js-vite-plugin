## @rjs-dev/vite-plugin

Official Vite plugin for [r-js](https://github.com/SergeyMosin/r-js) framework.

### Installation

```bash
npm i -D @rjs-dev/vite-plugin
```

### Usage

```js
// vite.config.js
import { defineConfig } from 'vite'
import rjsPlugin from '@rjs-dev/vite-plugin'

export default defineConfig({
  plugins: [
    rjsPlugin({
      views: 'src/views/*.html', // optional
      // tag: '#comment' for Nginx SSI style '<!--# include ... -->' | default 'embed'
    })
  ]
})
```

### Supported Include/Embed tags

Default embed config `{tag:'embed'}`
```html
<embed type="text/rjs" src="/path/to/component.html">
```

Nginx SSI style comments `{tag:'#comment'}`
```html
<!--# include file="/path/to/component.html" -->
```
