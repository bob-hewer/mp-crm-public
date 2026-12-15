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
}

// UsesClock reports whether a predicate can change without a new record
// version. A quoted context name is a literal, and the actor is not a clock.
func (n *Node) UsesClock() bool {
	if n == nil {
		return false
	}
	if p, ok := n.Value.(parameter); ok {
		return p.name == "now" || p.name == "today"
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
	case "today":
		p.kind = "date"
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

// Bind without inventing a user or sampling a clock during publication.
func checkLiteral(op, kind string, raw any) error {
	if p, ok := raw.(parameter); ok {
		return Validate(op, kind, p.kind)
	}
	_, err := Literal(op, kind, raw)
	return err
}

// Literal supplies a typed scalar to both the SQL compiler and the in-memory
// rule evaluator. No client-provided replacement for a context input is used.
func (env Environment) Literal(op, kind string, raw any) (any, error) {
	if p, ok := raw.(parameter); ok {
		if err := Validate(op, kind, p.kind); err != nil {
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
			if p.name == "today" {
				raw = env.Now.In(p.zone).Format(time.DateOnly)
			}
		}
	}
	return Literal(op, kind, raw)
}
