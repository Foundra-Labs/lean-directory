# Whirlpools math in Lean (bounty target)

The Lean that Charon and Aeneas produce from `../crate` (Whirlpools commit `0f478e7a`, Apache-2.0, see `../EXTRACTION.md`). Proof bounties b-030 to b-033 state properties of these definitions. Nothing here is proved; it is the model the bounties are about.

- `OrcaWhirlpoolMath/Types.lean`, `Funs.lean`: Aeneas output, unchanged apart from the module name (`Crate.` renamed to `OrcaWhirlpoolMath.`).
- `OrcaWhirlpoolMath/FunsExternal.lean`: the Rust standard library functions Aeneas has no model for. Six are written here as `def`s, each with a one-line comment saying what it models: `i32::abs` (fails on `i32::MIN`, as Rust panics with overflow checks on), `i128::unsigned_abs`, `i32::try_from(i128)`, `&u128 << u32` and `&u128 >> u32` (fail for a shift of 128 or more), `<[T]>::last`. The two `core::fmt` functions stay `axiom`s; only the `Debug` impls use them, and a bounty proof that leaned on them would fail the axiom check.
- Toolchain: Lean 4.36.0, Aeneas `bdd300b` (tag `nightly-2026.12.03-bdd300b`, which brings Mathlib `fc4f59e`), Charon `c15e066`.

Regenerate: `charon cargo --preset=aeneas` in `../crate`, then `aeneas -backend lean -split-files` on the `.llbc`, then the rename and the models above.

Build: `lake exe cache get` (Mathlib's prebuilt files, through Aeneas), then `lake build`.

At this commit `U256Muldiv::div` can fail: the add-back step of `div_loop` reads word 4 of a 4-word array when it corrects the top word. Whirlpools fixed it on 6 Oct 2026 (commit `4aac511c`, under its later licence, not copied here). The model keeps the bug; b-030 is about every input where `div` returns.
