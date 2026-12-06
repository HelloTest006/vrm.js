# Bundled decoders

Third-party decoders for compressed glTF data. Each is loaded only when a file needs it.

| File | What | From | License |
| --- | --- | --- | --- |
| `meshopt_decoder.js` | `EXT_meshopt_compression`, `KHR_meshopt_compression` | [meshoptimizer](https://github.com/zeux/meshoptimizer) 1.3 (`meshopt_decoder.mjs`) | MIT, © Arseny Kapoulkine |
| `draco_decoder.js`, `draco_decoder.wasm` | `KHR_draco_mesh_compression` | [Draco](https://github.com/google/draco), the glTF build shipped with three.js r170 | Apache-2.0, © Google |
| `basis_transcoder.js`, `basis_transcoder.wasm` | `KHR_texture_basisu` (KTX2) | [Basis Universal](https://github.com/BinomialLLC/basis_universal), the build shipped with three.js r170 | Apache-2.0, © Binomial LLC |

The two wrapped scripts are unchanged apart from their last lines: the CommonJS / AMD export is replaced by `export default`, which makes them ES modules.
