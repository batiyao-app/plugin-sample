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
tools/simulate.mjs    runs a plugin on your computer, as the app does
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

The simulator checks the manifest, runs the entry point in a sandbox with
exactly what the spec's closed list gives a plugin, and sends `initialize`,
`tools/list` and your `tools/call`. Leave the tool out to check the manifest
and the start only. At the end it lists every connection the plugin tried,
allowed or refused, as the app's activity list shows it. It is a helper: the
app's own checks are the ones that count.

- **Requests go out as the app sends them:** your headers and nothing else.
  Some sites refuse a request without a `User-Agent`, so set one if yours
  does. Wikipedia does, which is why this sample sends one.
- **Settings** from `user_config`: `BATIYAO_PLUGIN_CONFIG`, as JSON.
- **Sign-ins (1.2):** give it tokens in `BATIYAO_PLUGIN_SIGN_IN`
  (`{"<id>":"<access token>"}`). It doesn't open a browser.
- **A file input:** write `"@photo.jpg"` as its value to send that file.
- **Files handed over (1.3)** are written to a temporary folder it names.

## The self-check

The [`self-check`](https://github.com/batiyao-app/plugin-sample/tree/self-check)
branch is a second plugin that tests the place it runs in: whether a phone or
computer gives plugins everything the spec promises. Add it with
`https://github.com/batiyao-app/plugin-sample/tree/self-check-1.0.0` and ask
Batiyao AI to run the self-check.

## Privacy

This plugin sends the article title you ask about to Wikipedia
(`en.wikipedia.org`) and returns what Wikipedia answers. It keeps nothing, and
sends nothing anywhere else. Wikipedia's own privacy policy applies to that
request: https://foundation.wikimedia.org/wiki/Policy:Privacy_policy

## Licence

MIT. Article text comes from Wikipedia under CC BY-SA 4.0, and each answer
links to its article.
