## What this changes

<!-- One line: which tool you're adding or changing, and its slug. -->

**Type:** ecosystem listing / core library / other

**Repository:** <!-- https://github.com/owner/repo for an ecosystem listing -->

**Are you the author of the tool?** yes / no

## Checklist

See [registry/CONTRIBUTING-TOOL.md](https://github.com/kaylum54/lean-directory/blob/main/registry/CONTRIBUTING-TOOL.md).

- [ ] One tool per pull request
- [ ] Ecosystem listing: `npm run check:ecosystem` passes and only `registry/ecosystem.json` changed (CI rebuilds the index)
- [ ] Core library: `npm test` passes and the regenerated `registry/index.json` and `registry/index.mjs` are committed
- [ ] Licence is MIT, Apache-2.0 or BSD-3-Clause
- [ ] The summary describes what the code does today
- [ ] Core library only: the `VERIFIED [core]` line from `npm run build:registry` is pasted below

```
VERIFIED [core] ...
```
