import Std

namespace NoLookahead

-- One prevalidated stream, timestamps in minutes. Revisions with conflicting
-- payloads at an identical availability timestamp are handled by the JS index.
structure Bar where
  start : Nat
  available : Nat
  price : Nat
  volume : Nat
  deriving DecidableEq

def known (t : Nat) (r : Bar) := decide (r.start + 5 ≤ t ∧ r.available ≤ t)

def prefixAt (t : Nat) (rows : List Bar) := rows.filter (known t)

def newer (current : Option Bar) (r : Bar) : Option Bar :=
  match current with
  | none => some r
  | some old => if old.available < r.available then some r else current

def lookup (t start : Nat) (rows : List Bar) :=
  ((prefixAt t rows).filter fun r => r.start == start).foldl newer none

-- A decision can use arbitrary fixed feature and risk functions. Its sole
-- market-data argument is a lookup scoped to that decision, including revisions.
def decideAt {α : Type} (t : Nat) (rows : List Bar)
    (rule : (Nat → Option Bar) → α) := rule (fun start => lookup t start rows)

theorem noninterference {t : Nat} {a b : List Bar} (same : prefixAt t a = prefixAt t b)
    {α : Type} (rule : (Nat → Option Bar) → α) :
    decideAt t a rule = decideAt t b rule := by
  simp only [decideAt, lookup, same]

theorem ignoresLate {t : Nat} (a later : List Bar)
    (h : ∀ r ∈ later, known t r = false) :
    prefixAt t (a ++ later) = prefixAt t a := by
  have empty : later.filter (known t) = [] := by
    apply List.filter_eq_nil_iff.mpr
    intro r hr
    simp [h r hr]
  simp [prefixAt, empty]

structure Order where
  enter : Bool
  similar : Bool
  size : Nat
  entryTime : Nat
  deriving DecidableEq

def strategy (t budget : Nat) (readBar : Nat → Option Bar) : Order :=
  match readBar (t-5), readBar (t-20) with
  | some r, some p =>
      let enter := decide (100 * r.price ≥ 101 * p.price)
      let similar := decide (r.price > 100 ∧ r.volume ≥ 10)
      ⟨enter, similar, if enter then budget else 0, t+5⟩
  | _, _ => ⟨false, false, 0, t+5⟩

theorem orderStable {t : Nat} {a b : List Bar} (same : prefixAt t a = prefixAt t b)
    (budget : Nat) :
    decideAt t a (strategy t budget) = decideAt t b (strategy t budget) :=
  noninterference same _

-- A filter that checks the provider timestamp alone leaks the 10:05 close.
def early : Bar := ⟨600,601,103,10⟩
example : early.available ≤ 602 ∧ lookup 602 600 [early] = none ∧
    lookup 605 600 [early] = some early := by decide

def base : List Bar := [⟨600,605,100,10⟩,⟨615,620,102,10⟩]
example : prefixAt 620 (base ++ [⟨615,621,95,1⟩]) = prefixAt 620 base := by decide

def outcome (entry exitPrice : Int) := exitPrice - entry
example : outcome 100 103 ≠ outcome 100 100 := by decide
end NoLookahead

open NoLookahead in
def main : IO Unit := do
  for stamp in [616,620,621] do
    for correction in [619,620,621,630] do
      for price in [98,100,101,103] do
        for volume in [9,10,11] do
          if stamp ≠ correction then
            let rows := [Bar.mk 600 605 100 10, Bar.mk 615 stamp 102 10, Bar.mk 615 correction price volume]
            let selected := (lookup 620 615 rows).map Bar.price |>.getD 0
            for budget in [1,100,317] do
              let r := decideAt 620 rows (strategy 620 budget)
              IO.println s!"{stamp},{correction},{price},{volume},{budget},{selected},{r.enter},{r.similar},{r.size},{r.entryTime}"
