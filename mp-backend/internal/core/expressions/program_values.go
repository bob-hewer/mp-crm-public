package expressions

import (
	"fmt"
	"strings"
	"time"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

var ErrDivisionByZero = fmt.Errorf("division by zero: %w", records.ErrInvalid)
var ErrCalculationOverflow = fmt.Errorf("calculation exceeds the result domain: %w", records.ErrInvalid)

// EvaluateProgram consumes only catalog programs. The caller supplies the
// complete authorized dependency set. Operators use the same Go evaluator
// as query Fx, including exact numeric reductions over projected collections.
func EvaluateProgram(p *formula.Program, inputs map[string]Value) (Value, error) {
	resolve := func(path string) (Value, error) {
		v, ok := inputs[path]
		if !ok {
			return Value{}, records.ErrInvalid
		}
		return v, nil
	}
	return EvaluateProgramAt(p, resolve, time.Now())
}

// EvaluateProgramWithResolver reads only the inputs the program consumes.
// The caller must still check access to all dependencies before evaluation.
func EvaluateProgramWithResolver(p *formula.Program, resolve func(string) (Value, error)) (Value, error) {
	return EvaluateProgramAt(p, resolve, time.Now())
}

// EvaluateProgramAt freezes the clock once for TODAY and NOW in this program.
func EvaluateProgramAt(p *formula.Program, resolve func(string) (Value, error), now time.Time) (Value, error) {
	now = now.UTC().Truncate(time.Microsecond)
	baseResolve := resolve
	resolve = func(path string) (Value, error) {
		switch path {
		case "$clock.now":
			return Value{Kind: "datetime", Data: now.Format(time.RFC3339Nano)}, nil
		case "$clock.today":
			return Value{Kind: "date", Data: now.Format(time.DateOnly)}, nil
		default:
			if baseResolve == nil {
				return Value{}, records.ErrInvalid
			}
			return baseResolve(path)
		}
	}
	scalar := func(n *formula.Instruction) (Value, error) {
		v, err := evaluateFormula(instructionFormula(n), resolve)
		if err != nil {
			return Value{}, err
		}
		if v.Inaccessible {
			return Value{}, records.ErrForbidden
		}
		if number, ok := v.Data.(decimal.Decimal); ok {
			v.Data = number.String()
		}
		data, ok := records.QueryScalar(v.Kind, v.Data)
		if !ok {
			if v.Kind == "decimal" || v.Kind == "integer" {
				return Value{}, ErrCalculationOverflow
			}
			return Value{}, records.ErrInvalid
		}
		v.Data = data
		return v, nil
	}
	if p.Root.Op != "template" {
		return scalar(p.Root)
	}
	var text strings.Builder
	for _, part := range p.Root.Args {
		if part.Op == "text" {
			text.WriteString(part.Value)
			continue
		}
		v, err := scalar(part)
		if err != nil {
			return Value{}, err
		}
		if v.Data == nil {
			continue
		}
		value := fmt.Sprint(v.Data)
		if v.Kind == "decimal" {
			n, err := numberValue(v)
			if err != nil {
				return Value{}, err
			}
			value = n.number.String()
		}
		text.WriteString(value)
	}
	return Value{Kind: "text", Data: text.String()}, nil
}

func instructionFormula(n *formula.Instruction) *Formula {
	f := &Formula{Op: n.Op, Number: n.Value, Name: n.Name, Field: n.Path}
	if n.Op == "text" {
		f.Text = n.Value
	}
	if n.Op == "numerator" {
		f.Op = "field"
	}
	if n.Op == "call" {
		for _, arg := range n.Args {
			f.Args = append(f.Args, instructionFormula(arg))
		}
	} else if len(n.Args) == 2 {
		f.Left, f.Right = instructionFormula(n.Args[0]), instructionFormula(n.Args[1])
	}
	return f
}
