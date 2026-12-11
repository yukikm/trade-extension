import Std

/- PositionCap v1. One account and market in net mode, exact integral lots,
   ordinary orders only. All pre-existing remainders are reserved independently
   on their respective sides. No price, matching priority or clock assumptions.
   A size increase or direction change requires fresh admission. -/
namespace PositionCap

inductive Side where
  | buy | sell
inductive Action where
  | fill | part | cancel | amend

structure Book where
  position : Int
  buy : Nat
  sell : Nat

def upper (s : Book) := s.position + (s.buy : Int)
def lower (s : Book) := s.position - (s.sell : Int)
def allowed (cap : Nat) (s : Book) : Bool :=
  decide (upper s ≤ (cap : Int) ∧ -(cap : Int) ≤ lower s)

def reserve (s : Book) (side : Side) (size : Nat) : Book :=
  match side with
  | .buy => { s with buy := s.buy + size }
  | .sell => { s with sell := s.sell + size }

-- 'before' selects one order within the corresponding side total. Permitting
-- any such decomposition overapproximates the book with fixed order IDs.
structure Event where
  side : Side
  before : Nat
  action : Action
  quantity : Nat

def valid (s : Book) (e : Event) : Prop :=
  0 < e.before ∧ e.before ≤ (match e.side with | .buy => s.buy | .sell => s.sell) ∧
  match e.action with
  | .fill => e.quantity = e.before
  | .part | .amend => 0 < e.quantity ∧ e.quantity < e.before
  | .cancel => e.quantity = 0

def applyEvent (s : Book) (e : Event) : Book :=
  let filled := match e.action with
    | .fill | .part => e.quantity
    | .cancel | .amend => 0
  let removed := match e.action with
    | .fill | .part => e.quantity
    | .cancel => e.before
    | .amend => e.before - e.quantity
  match e.side with
  | .buy => ⟨s.position + (filled : Int), s.buy - removed, s.sell⟩
  | .sell => ⟨s.position - (filled : Int), s.buy, s.sell - removed⟩

theorem preserves {cap : Nat} {s : Book} (e : Event)
    (ok : allowed cap s = true) (legal : valid s e) :
    allowed cap (applyEvent s e) = true := by
  rcases e with ⟨side, before, action, quantity⟩
  cases side <;> cases action <;>
    simp [allowed, upper, lower, valid, applyEvent] at * <;> omega

-- Any finite prefix may end between partial fills. No assumption that every
-- remainder eventually executes or that buys precede sells.
inductive Reaches (cap : Nat) (start : Book) : Book → Prop where
  | initial : Reaches cap start start
  | update {s : Book} (path : Reaches cap start s) (e : Event) (legal : valid s e) :
      Reaches cap start (applyEvent s e)
  | acceptOrder {s : Book} (path : Reaches cap start s) (side : Side) (size : Nat)
      (positive : 0 < size) (ok : allowed cap (reserve s side size) = true) :
      Reaches cap start (reserve s side size)

theorem invariant {cap : Nat} {start finish : Book} (ok : allowed cap start = true)
    (path : Reaches cap start finish) : allowed cap finish = true := by
  induction path with
  | initial => exact ok
  | update _ e legal ih => exact preserves e ih legal
  | acceptOrder _ _ _ _ checked _ => exact checked

theorem positionBound {cap : Nat} {start finish : Book} (ok : allowed cap start = true)
    (path : Reaches cap start finish) :
    -(cap : Int) ≤ finish.position ∧ finish.position ≤ (cap : Int) := by
  have h := invariant ok path
  simp [allowed, upper, lower] at h
  omega

-- The executable comparison uses one other order per side (zero = absent)
-- plus the selected order. The old test checks each one in isolation.
def fits (cap : Nat) (p : Int) : Bool := decide (-(cap : Int) ≤ p ∧ p ≤ (cap : Int))
def legacyAllowed (cap : Nat) (others : Book) (e : Event) : Bool :=
  fits cap others.position && fits cap (upper others) && fits cap (lower others) &&
    fits cap (match e.side with
      | .buy => others.position + (e.before : Int)
      | .sell => others.position - (e.before : Int))

def prior : Book := ⟨8, 2, 0⟩
def bid : Event := ⟨.buy, 2, .fill, 2⟩
def both := reserve prior bid.side bid.before

theorem oldCounterexample :
    allowed 10 prior = true ∧ legacyAllowed 10 prior bid = true ∧ allowed 10 both = false ∧
    valid both bid ∧ valid (applyEvent both bid) bid ∧
    (applyEvent (applyEvent both bid) bid).position = 12 := by
  simp [allowed, legacyAllowed, fits, upper, lower, prior, bid, both, valid, applyEvent, reserve]

def emit (cap : Nat) (other : Book) (e : Event) : IO Unit := do
  let s := reserve other e.side e.before
  let t := applyEvent s e
  let side := match e.side with | .buy => "buy" | .sell => "sell"
  let action := match e.action with
    | .fill => "fill" | .part => "partial" | .cancel => "cancel" | .amend => "amend"
  IO.println (s!"{other.position},{cap},{other.buy},{other.sell},{side},{e.before},{action},{e.quantity}," ++
    s!"{allowed cap s},{legacyAllowed cap other e},{upper s},{lower s},{t.position},{t.buy},{t.sell}")

end PositionCap

open PositionCap in
def main : IO Unit := do
  emit 10 prior bid
  emit 10 ⟨10, 0, 0⟩ bid
  for cap in ([1, 3, 10] : List Nat) do
    let c : Int := cap
    for p in [-c-1, -c, -c+1, 0, c-1, c, c+1] do
      for side in [Side.buy, Side.sell] do
        for other in [Book.mk p 0 0, Book.mk p 1 0, Book.mk p 0 1, Book.mk p cap cap] do
          for size in [1, 2, 2*cap, 2*cap+1] do
            emit cap other ⟨side, size, .fill, size⟩
            emit cap other ⟨side, size, .cancel, 0⟩
            if size > 1 then
              emit cap other ⟨side, size, .part, 1⟩
              emit cap other ⟨side, size, .amend, size-1⟩
