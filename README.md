# Batiyao AI plugin sample

A complete AI plugin that follows the spec at
[developer.batiyao.com/ai-plugins](https://developer.batiyao.com/ai-plugins).
It has one read-only tool, `wiki_summary`, which reads the short summary of an
English Wikipedia article. Its only allowed host is `https://en.wikipedia.org`.

Use it as a starting point: copy the repository, change the manifest and the
tool, and keep the shape.

```
batiyao-plugin.json   the manifest
icon.png              the logo (required: a square PNG, 256–1024 px)
dist/plugin.js        the entry point (plain JavaScript, no dependencies)
tools/simulate.mjs    runs a plugin on your computer, roughly as the app does
```

## Add it in Batiyao

In Batiyao, open **Connectors**, and add this address:

```
https://github.com/batiyao-app/plugin-sample
```

It's added switched off. Switch it on, and ask Batiyao AI with `/wiki-summary`.

## Try it on your computer

Needs Node.js 20 or later.

```
node tools/simulate.mjs . wiki_summary '{"title":"Taj Mahal"}'
```

The simulator checks the manifest's main rules, runs the entry point in a
sandbox that has only what the spec gives a plugin (`fetch` to
`allowed_hosts`, `batiyao.plugin`), and sends `initialize`, `tools/list` and
your `tools/call`. Settings from `user_config` come from the
`BATIYAO_PLUGIN_CONFIG` environment variable, as JSON. At the end it lists
every connection the plugin tried, allowed or refused, as the app's activity
list shows it. It is a helper: the app's own checks are the ones that count.

Spec 1.2 sign-ins run with tokens you give it in `BATIYAO_PLUGIN_SIGN_IN` (`{"<id>":"<access token>"}`); it doesn't open a browser.

Spec 1.1 plugins (WebSocket, `batiyao.plugin.storage`, `notify`, progress,
`sent_to` for secret settings) run too; WebSocket needs Node.js 22, or
`node --experimental-websocket` on Node.js 20.

## Privacy

This plugin sends the article title you ask about to Wikipedia
(`en.wikipedia.org`) and returns what Wikipedia answers. It keeps nothing, and
sends nothing anywhere else. Wikipedia's own privacy policy applies to that
request: https://foundation.wikimedia.org/wiki/Policy:Privacy_policy

## Licence

MIT. Article text comes from Wikipedia under CC BY-SA 4.0, and each answer
links to its article.
