# Frozen evaluator

| Item | Value |
| --- | --- |
| Evaluator code revision used for the frozen runs | `217748fb0fbc39a3a9131168733d37bc3a099c02` |
| Reports and report commit | `8daafb0bd796b12f500ba9de7309ef47ea64be96` |
| Frozen tag | `frozen-2026-12-12` (the commit adding this file and `SHA256SUMS`) |
| MCP suite | `9bf0c8b6477901a33b18083302a8d4aba3b3450a` (suite v3, profile v3) |
| Application baseline | `459ea5c075adfb92010c90bdf962061ccc976772` |
| Images | `odoo:19.0@sha256:bbd1adfd309c51fe0f37bb5393cd7af7daf4b0618abffefea7809659a33d73a0`, `postgres:16@sha256:9e2cf6287f25c3151f4c9421ccce2b17f3e60061c111a29165e0d2cdd9ff0a97` |
| Key file digests | see below; full list in `SHA256SUMS` |

Verify before reuse:

```bash
git -C ~/Dropbox/Documents/src/kount/Odoo/Odoo-Kount-evaluator-v3 rev-parse frozen-2026-12-12
shasum -a 256 -c SHA256SUMS
```

Pin `adapter.mjs` and the chosen profile in a candidate's scope file with the digests below.

    bfcfa997b8bca5c81a5e73e3d28e6593dd70d8142499e477ee45b01612481b39  adapter.mjs
    10456adb760db632f72fc9bcffb375ec98bb31c1fdffbfa7d6a0913537034b00  addons/kount_eval_harness/models/harness.py
    6c8c197affab1b2aa81c9aad3fbc1e72b815087410860ea78a07774162d6c2b5  checks/supplemental.mjs
    699a9268c30157e64718b3027967c4ab60f79dded18b13ffb29cb5191445f992  controls/controls.mjs
    96c510544ebd17cabadc0345891dcdaeed063582438ed6a830846f55dd394456  doubles/kount_double.py
    b2fe8ac535dc9c42158d2a08ff2d01ed3b0ad863c7276bcc344e18dd07bcb02a  lab/build.mjs
    855afcd9f605c2cffc6d690b0ef23f3c529adeeec9628f9824790bafcaddd5da  lab/lab.mjs
    2e9c45cbb747b3fa3a8a0c1e838294f0b897906025b35436f2da260dd83625ae  lab/shopper.mjs
    77bb9b4ba6d70085e99cf435f92d7ff1f7e400a8b87957cebe46d965d7ba2358  package-lock.json
    bdcf93a192e822163579623a0fcdd0e9f34df2d204e8a6df4754dade24702ecd  profiles/post-delayed-manual.json
    578d6ba3079a5e803545e133fbee226865e09b6875886196d719a0cd8e70794d  profiles/pre-manual.json
    b50301679763544fdb13c66f18d3dde9ee805a13888614943f427b2dbcd4bbf4  run.mjs
