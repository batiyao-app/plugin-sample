// node build/wasm.js <folder with wabt installed>: more.wat -> dist/more.wasm
const fs = require("fs"), path = require("path");
require(path.join(process.argv[2], "node_modules/wabt"))().then((w) => {
  const m = w.parseWat("more.wat", fs.readFileSync(path.join(__dirname, "more.wat"), "utf8"),
    { mutable_globals: true, sat_float_to_int: true, sign_extension: true, multi_value: true, bulk_memory: true, reference_types: true });
  m.validate();
  const { buffer } = m.toBinary({ write_debug_names: false });
  fs.writeFileSync(path.join(__dirname, "../dist/more.wasm"), buffer);
  console.log(buffer.length, "bytes");
}).catch((e) => { console.error(String(e.message ?? e).slice(0, 2000)); process.exit(1); });
