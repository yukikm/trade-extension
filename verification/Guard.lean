import Std

/- Guard v1. Data is normalized before this model: positions and sizes are
   integer lots of the same base asset, after the venue's exact/floor check.
   An ambiguous route, leg, side, position or lot is not an entry signal.
   Only verified close-only TP/SL routes may map to reduceOnly. -/
namespace Guard
inductive Purpose where
  | unknown | cancel | reduceOnly | reduce | close | opening | increase | reverse
  deriving DecidableEq
inductive Decision where
  | unknown | pass | pause
  deriving DecidableEq
inductive Route where
  | unverified | stale | cancel | reduceOnly | takeProfit | stopLoss | unsupported
  | net | replace | hedgeOpen (long : Bool) | hedgeClose (long : Bool) | noLeg
inductive Rule where
  | inactive | unknown | active (untilMs : Int)

def netPurpose (p q : Int) (buy : Bool) : Purpose :=
  if q ≤ 0 then .unknown
  else if p = 0 then .opening
  else if decide (0 < p) = buy then .increase
  else if q = p.natAbs then .close
  else if q < p.natAbs then .reduce
  else .reverse

def purpose (route : Route) (p q : Int) (buy : Bool) : Purpose :=
  match route with
  | .cancel => .cancel
  | .reduceOnly | .takeProfit | .stopLoss => .reduceOnly
  | .net | .replace => netPurpose p q buy
  | .hedgeOpen long =>
      if p < 0 ∨ q ≤ 0 ∨ long ≠ buy then .unknown
      else if p = 0 then .opening else .increase
  | .hedgeClose long =>
      if p < 0 ∨ q ≤ 0 ∨ long = buy ∨ q > p then .unknown
      else if q = p then .close else .reduce
  | .noLeg | .unverified | .stale | .unsupported => .unknown

def active (now : Int) : Rule → Bool
  | .active t => decide (now < t)
  | _ => false

-- A missing or invalid clock/list is normalized to none. Invalid rule times
-- map to unknown, while another valid active rule can still pause exposure.
def verdict (k : Purpose) (evidence : Option (Int × List Rule)) : Decision :=
  match k with
  | .unknown => .unknown
  | .reduceOnly | .reduce | .close | .cancel => .pass
  | .opening | .increase | .reverse =>
    match evidence with
    | none => .unknown
    | some (now, rules) =>
      if rules.any (active now) then .pause
      else if rules.all (fun r => match r with | .inactive => true | _ => false)
        then .pass else .unknown

theorem pauseRequiresNew (k : Purpose) (e : Option (Int × List Rule))
    (h : verdict k e = .pause) :
    k = .opening ∨ k = .increase ∨ k = .reverse := by
  cases k <;> simp_all [verdict]

theorem exitsPass (e : Option (Int × List Rule)) (p q : Int) (buy : Bool) :
    verdict (purpose .cancel p q buy) e = .pass ∧
    verdict (purpose .reduceOnly p q buy) e = .pass ∧
    verdict (purpose .takeProfit p q buy) e = .pass ∧
    verdict (purpose .stopLoss p q buy) e = .pass ∧
    verdict .unknown e ≠ .pause := by
  simp [purpose, verdict]

-- Opposite-side net orders sell a long or buy a short.
theorem netExit (p q : Int) (buy : Bool) (hp : p ≠ 0) (hq : 0 < q)
    (opposite : decide (0 < p) ≠ buy) (small : q ≤ p.natAbs)
    (e : Option (Int × List Rule)) :
    verdict (netPurpose p q buy) e = .pass := by
  have positive : ¬ q ≤ 0 := by omega
  by_cases same : q = p.natAbs
  · simp [netPurpose, hp, positive, opposite, same, verdict]
  · have smaller : q < p.natAbs := by omega
    simp [netPurpose, hp, positive, opposite, same, smaller, verdict]

theorem netReversal (p q : Int) (buy : Bool) (hp : p ≠ 0)
    (opposite : decide (0 < p) ≠ buy) (large : (p.natAbs : Int) < q)
    (now expiry : Int) (running : now < expiry) :
    netPurpose p q buy = .reverse ∧
    verdict (netPurpose p q buy) (some (now, [.active expiry])) = .pause := by
  have positive : ¬ q ≤ 0 := by omega
  have diff : q ≠ (p.natAbs : Int) := by omega
  have high : ¬ q < (p.natAbs : Int) := by omega
  simp [netPurpose, hp, positive, opposite, diff, high,
    verdict, active, running]

theorem hedgeExit (p q : Int) (buy long : Bool) (e : Option (Int × List Rule)) :
    verdict (purpose (.hedgeClose long) p q buy) e ≠ .pause := by
  simp only [purpose]
  split
  · simp [verdict]
  · split <;> simp [verdict]

theorem expired (now expiry : Int) (done : expiry ≤ now) (k : Purpose) :
    verdict k (some (now, [.active expiry])) ≠ .pause := by
  cases k <;> simp [verdict, active, done]

-- Treating any opposite-side order as an exit would let a new short pass.
example : netPurpose 2 3 false = .reverse ∧
    verdict (netPurpose 2 3 false) (some (99, [.active 100])) = .pause := by decide

def purposeText : Purpose → String
  | .unknown => "unknown" | .cancel => "cancel" | .reduceOnly => "reduceOnly"
  | .reduce => "reduce" | .close => "close" | .opening => "open"
  | .increase => "increase" | .reverse => "reverse"

def decisionText : Decision → String
  | .unknown => "unknown" | .pass => "pass" | .pause => "pause"

def routes : List (String × Route) :=
  [("unverified", .unverified), ("stale", .stale), ("cancel", .cancel),
   ("reduceOnly", .reduceOnly), ("takeProfit", .takeProfit), ("stopLoss", .stopLoss),
   ("unsupported", .unsupported), ("order", .net), ("replace", .replace),
   ("openLong", .hedgeOpen true), ("openShort", .hedgeOpen false),
   ("closeLong", .hedgeClose true), ("closeShort", .hedgeClose false), ("noLeg", .noLeg)]

def casesFor (now : Int) : List (String × Option (Int × List Rule)) :=
  [("invalid", none), ("inactive", some (now, [.inactive])),
   ("unknown", some (now, [.unknown])), ("active", some (now, [.active 100])),
   ("mixed", some (now, [.unknown, .active 100]))]
end Guard

open Guard in
def main : IO Unit := do
  for (label, route) in routes do
    for p in ([-2, 0, 2] : List Int) do
      for q in ([0, 1, 2, 3] : List Int) do
        for buy in [true, false] do
          let kind := purpose route p q buy
          let side := if buy then "buy" else "sell"
          for now in ([99, 100, 101] : List Int) do
            for (rule, evidence) in casesFor now do
              let d := verdict kind evidence
              IO.println s!"{label},{p},{q},{side},{now},{rule},{purposeText kind},{decisionText d}"
