/- Bounty audit, run by scripts/check-bounty.mjs as `lean --run bounty-audit.lean <nonce> <theorem> <proofModule>
<expectedModule> <oleanRoot>...`. It imports only Lean itself; the submission (`<proofModule>`) and the published
statement elaborated with `sorry` in a job that never saw the submission (`<expectedModule>`) load inside main through
importModules with extensions off, so no [init] code runs and no precomputed axiom table is read. Each is loaded into
its own environment, since both declare the theorem. Every marker line carries the nonce, which only the caller knows. -/
import Lean
open Lean

def allowed : List Name := [``propext, ``Classical.choice, ``Quot.sound]

/-- The axioms under `c`, from the declarations' own types and values. -/
partial def axiomsOf (env : Environment) (c : Name) : StateM (NameMap NameSet) NameSet := do
  if let some s := (← get).find? c then return s
  modify (·.insert c {})
  let some ci := env.find? c | return {}
  let mut s : NameSet := if ci matches .axiomInfo _ then ({} : NameSet).insert c else {}
  let mut used := ci.type.getUsedConstants ++ ((ci.value? (allowOpaque := true)).map (·.getUsedConstants)).getD #[]
  if let .inductInfo v := ci then used := used ++ v.ctors.toArray
  for d in used do
    for a in ← axiomsOf env d do s := s.insert a
  modify (·.insert c s)
  return s

def moduleOf (env : Environment) (c : Name) : Option Name :=
  (env.getModuleIdxFor? c).map fun i => env.header.moduleNames[i.toNat]!

/-- `none` when every constant reachable from `roots` names the same declaration in both environments: one from
the same module outside the two bounty modules, or a definition each bounty module declares (an auxiliary `match_N`
the statement elaborated to) with equal universe names, type and value. Otherwise the first constant that differs. -/
def firstDifference (envP envE : Environment) (pm em : Name) (roots : List Name) : Option Name := Id.run do
  let mut seen : NameSet := {}
  let mut todo := roots
  while true do
    match todo with
    | [] => break
    | c :: rest =>
      todo := rest
      if seen.contains c then continue
      seen := seen.insert c
      match moduleOf envP c, moduleOf envE c, envP.find? c, envE.find? c with
      | some a, some b, some (.defnInfo x), some (.defnInfo y) =>
        if a == pm && b == em then
          unless x.levelParams == y.levelParams && x.type == y.type && x.value == y.value do return some c
          todo := x.type.getUsedConstants.toList ++ x.value.getUsedConstants.toList ++ todo
        else if a != b || a == pm || b == em then return some c
      | some a, some b, some _, some _ =>
        if a != b || a == pm || b == em then return some c
      | _, _, _, _ => return some c
  return none

def main (args : List String) : IO UInt32 := do
  let nonce :: thm :: pmS :: emS :: roots := args | throw <| IO.userError "usage: bounty-audit nonce theorem proofModule expectedModule root..."
  if ← isInitializerExecutionEnabled then throw <| IO.userError "initializer execution is on: refusing to import"
  searchPathRef.set ((← findSysroot) / "lib" / "lean" :: roots.map System.FilePath.mk)
  let t := thm.toName
  let pm := pmS.toName
  let em := emS.toName
  let say (s : String) : IO Unit := IO.println s!"LDB {nonce} {s}"
  let envE ← importModules #[{ module := em }] {} (loadExts := false)
  let envP ← importModules #[{ module := pm }] {} (loadExts := false)
  say s!"IMPORTS_EXPECTED {envP.header.moduleNames.contains em}"
  match envP.find? t with
  | none => say "FOUND none -"
  | some ci =>
    let kind := match ci with
      | .thmInfo _ => "theorem" | .axiomInfo _ => "axiom" | .defnInfo _ => "def" | .opaqueInfo _ => "opaque" | _ => "other"
    say s!"FOUND {kind} {(moduleOf envP t).getD `none}"
    let same : String := match envE.find? t with
      | some (.thmInfo e) =>
        if moduleOf envE t != some em then "false expected-module"
        else if ci.levelParams != e.levelParams then "false universe-parameters"
        else if ci.type != e.type then "false type"
        else match firstDifference envP envE pm em ci.type.getUsedConstants.toList with
          | none => "true -"
          | some c => s!"false {c}"
      | _ => "false expected-missing"
    say s!"SAME {same}"
    let (axs, _) := (axiomsOf envP t).run {}
    say s!"AXIOMS {",".intercalate (axs.toList.map toString)}"
  -- Every declaration of the submission, used or not: an unused sorry or a local axiom fails the check.
  match envP.header.moduleNames.idxOf? pm with
  | none => say "MODULE missing"
  | some i =>
    let mut cache : NameMap NameSet := {}
    for name in envP.header.moduleData[i]!.constNames do
      let (axs, c) := (axiomsOf envP name).run cache
      cache := c
      for a in axs do
        unless allowed.contains a do say s!"BAD {name} {a}"
    for (decl, _) in regularInitAttr.ext.getModuleEntries envP i ++ builtinInitAttr.ext.getModuleEntries envP i do
      say s!"INIT {decl}"
  say "DONE"
  return 0
