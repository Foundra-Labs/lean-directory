# SPL Stake Pool math in Lean (bounty target)

The Lean that Charon and Aeneas produce from `../crate` (solana-program/stake-pool commit `26ca9dd1`, Apache-2.0, see `../EXTRACTION.md`). Proof bounty b-029 states a property of these definitions. Nothing here is proved; it is the model the bounty is about.

- `SplStakePoolCore/Types.lean`, `Funs.lean`: Aeneas output, unchanged apart from the module name (`Crate.` renamed to `SplStakePoolCore.`).
- `SplStakePoolCore/FunsExternal.lean`: Aeneas's template with its four standard library functions (`u64::try_from(u128)`, `Option`'s `?` operator, `Result::ok`) written as `def`s by `packages/prove`'s models.
- Toolchain: Lean 4.36.0, Aeneas `bdd300b` (tag `nightly-2026.12.03-bdd300b`, which brings Mathlib `fc4f59e`), Charon `c15e066`.

Build: `lake exe cache get` (Mathlib's prebuilt files, through Aeneas), then `lake build`.
