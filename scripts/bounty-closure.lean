/- Import closure of a bounty target, run by scripts/check-bounty.mjs (exportTarget) as `lean --run bounty-closure.lean
<module,module,...> <oleanRoot>...`. Prints the .olean path of every module the given modules import, directly or not,
found under the roots, one per line, then `DONE`. It reads each module's header with readModuleData and never imports
or runs anything; modules of the toolchain itself are skipped. -/
import Lean
open Lean

partial def visit (sysroot : System.FilePath) (m : Name) : StateT NameSet IO Unit := do
  if (← get).contains m then return
  modify (·.insert m)
  let f ← findOLean m
  unless ← f.pathExists do throw <| IO.userError s!"no .olean for {m} ({f})"
  let (d, _) ← readModuleData f
  for i in d.imports do visit sysroot i.module
  unless f.toString.startsWith sysroot.toString do IO.println f

def main (args : List String) : IO UInt32 := do
  let mods :: roots := args | throw <| IO.userError "usage: bounty-closure module,module,... root..."
  let sysroot := (← findSysroot) / "lib" / "lean"
  searchPathRef.set (sysroot :: roots.map System.FilePath.mk)
  let ((), _) ← ((mods.splitOn ",").filter (· ≠ "")).forM (visit sysroot ·.toName) |>.run {}
  IO.println "DONE"
  return 0
