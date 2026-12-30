package expressions

import (
	"time"
	_ "time/tzdata"

	"mpcrm/internal/core/records"
)

// Environment is the authoritative input of one evaluation. It never lives
// in a compiled definition or a shared query plan.
type Environment struct {
	Actor string
	Now   time.Time
}

type parameter struct {
	name, kind string
	zone       *time.Location
	upper      bool
}

// UsesClock reports whether a predicate can change without a new record
// version. A quoted context name is a literal, and the actor is not a clock.
func (n *Node) UsesClock() bool {
	if n == nil {
		return false
	}
	if n.LeftExpr.UsesClock() || n.RightExpr.UsesClock() {
		return true
	}
	if p, ok := n.Value.(parameter); ok {
		return p.name != "actor"
	}
	for _, child := range n.Args {
		if child.UsesClock() {
			return true
		}
	}
	return false
}

func parseParameter(v map[string]any) (parameter, error) {
	p := parameter{zone: time.UTC}
	p.name, _ = v["context"].(string)
	switch p.name {
	case "actor":
		p.kind = "uuid"
	case "now":
		p.kind = "datetime"
	case "today", "currentWeek", "previousWeek", "currentMonth", "previousMonth",
		"currentQuarter", "previousQuarter", "currentYear", "previousYear":
		p.kind = "period"
		if p.name == "today" {
			p.kind = "date"
		}
		if zone, present := v["timeZone"]; present && len(v) == 2 {
			id, ok := zone.(string)
			if !ok || id == "" || len(id) > 96 || id == "Local" {
				return parameter{}, records.ErrInvalid
			}
			loc, err := time.LoadLocation(id)
			if err != nil {
				return parameter{}, records.ErrInvalid
			}
			p.zone = loc
			return p, nil
		}
	default:
		return parameter{}, records.ErrInvalid
	}
	if len(v) != 1 {
		return parameter{}, records.ErrInvalid
	}
	return p, nil
}

// Expand only the comparison. The clock stays unresolved in both branches
// so the same compiled predicate also works after a calendar boundary.
func periodComparison(n *Node, p parameter) (*Node, error) {
	if n.LeftExpr != nil || n.Op != "eq" && n.Op != "ne" {
		return nil, records.ErrInvalid
	}
	op, first, last := "and", "gte", "lt"
	if n.Op == "ne" {
		// Complement the interval using two ordered comparisons. A missing
		// value matches neither, and an inaccessible value stays unknown.
		op, first, last = "or", "lt", "gte"
	}
	end := p
	end.upper = true
	return &Node{Op: op, Args: []*Node{
		{Field: n.Field, Op: first, Value: p},
		{Field: n.Field, Op: last, Value: end},
	}}, nil
}

func (p parameter) boundary(now time.Time, kind string) string {
	local := now.In(p.zone)
	y, m, d := local.Date()
	// Compute civil dates before converting midnight to an instant. Weeks
	// with daylight saving changes need not contain exactly 168 hours.
	step := 0
	if p.upper {
		step++
	}
	switch p.name {
	case "previousWeek", "previousMonth", "previousQuarter", "previousYear":
		step--
	}
	switch p.name {
	case "currentWeek", "previousWeek":
		d += 7*step - (int(local.Weekday())+6)%7
	case "currentMonth", "previousMonth":
		m, d = m+time.Month(step), 1
	case "currentQuarter", "previousQuarter":
		m, d = 1+3*((m-1)/3+time.Month(step)), 1
	case "currentYear", "previousYear":
		y, m, d = y+step, time.January, 1
	}
	if kind == "date" {
		return time.Date(y, m, d, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
	}
	return time.Date(y, m, d, 0, 0, 0, 0, p.zone).UTC().Format(time.RFC3339)
}

func (p parameter) validate(op, kind string) error {
	if p.kind == "period" {
		if (op == "gte" || op == "lt") && (kind == "date" || kind == "datetime") {
			return nil
		}
		return records.ErrInvalid
	}
	return Validate(op, kind, p.kind)
}

// Bind without inventing a user or sampling a clock during publication.
func checkLiteral(op, kind string, raw any) error {
	if p, ok := raw.(parameter); ok {
		return p.validate(op, kind)
	}
	_, err := Literal(op, kind, raw)
	return err
}

// Literal supplies a typed scalar to both the SQL compiler and the in-memory
// rule evaluator. No client-provided replacement for a context input is used.
func (env Environment) Literal(op, kind string, raw any) (any, error) {
	if p, ok := raw.(parameter); ok {
		if err := p.validate(op, kind); err != nil {
			return nil, err
		}
		if p.name == "actor" {
			if !records.ValidID(env.Actor) {
				return nil, records.ErrInvalid
			}
			raw = env.Actor
		} else {
			if env.Now.IsZero() {
				return nil, records.ErrInvalid
			}
			raw = env.Now.UTC().Format(time.RFC3339Nano)
			if p.kind == "period" {
				raw = p.boundary(env.Now, kind)
			} else if p.name == "today" {
				raw = env.Now.In(p.zone).Format(time.DateOnly)
			}
		}
	}
	return Literal(op, kind, raw)
}
