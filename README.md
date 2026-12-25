# Batiyao plugin self-check

An AI plugin that checks the place it runs in. A plugin should work the same
on every phone and on a computer's Batiyao AI Engine, so this one tests what
[developer.batiyao.com/ai-plugins](https://developer.batiyao.com/ai-plugins)
promises: every name in the closed list, WebAssembly, the network rules,
storage, settings, files and WebSocket refusals.

Add it in Batiyao under **Connectors** with this address, then ask Batiyao AI
to run the self-check:

```
https://github.com/batiyao-app/plugin-sample/tree/self-check-1.0.0
```

| Tool | What it does |
|---|---|
| `self_check` | Runs 31 checks and says what failed. `{"network": false}` leaves out the ones that reach Wikipedia. |
| `make_test_picture` | Makes a picture of one colour. It is marked `image.generate`, so it also tests an engine's side. |
| `return_picture` | Gives an attached picture back unchanged, with its SHA-256. Marked `image.edit`. |

On your own computer, with the sample's simulator:

```
git clone https://github.com/batiyao-app/plugin-sample
git clone -b self-check https://github.com/batiyao-app/plugin-sample self-check
node plugin-sample/tools/simulate.mjs self-check self_check
```

`dist/more.wasm` is made from `build/more.wat`: `npm i wabt` in a folder of
its own, then `node build/wasm.js <that folder>`.

## Privacy

`self_check` reads one public article from Wikipedia (`en.wikipedia.org`), by
its address and by one that redirects to it, to check that connections work.
It sends nothing about you, and nothing you type. A picture you attach is given back to
you and goes nowhere. The plugin keeps one test word in its own storage and
deletes it. Wikipedia's privacy policy applies to its part:
https://foundation.wikimedia.org/wiki/Policy:Privacy_policy

## Licence

MIT.
