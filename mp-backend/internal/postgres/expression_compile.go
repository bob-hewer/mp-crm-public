package postgres

import (
	"context"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// CompileExpression binds a program to the caller's current catalog and
// grants. A binding allows a dependency in some readable scope. It never
// grants access to a particular row or replaces authorization at evaluation.
func (r *RecordRepository) CompileExpression(ctx context.Context, p iam.Principal, object, sourceObject, text string) (*expressions.Program, error) {
	var program *expressions.Program
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		usedSource := false
		bound, err := expressions.Compile(text, func(key string) (string, error) {
			root := object
			if path, source := strings.CutPrefix(key, "$source."); source {
				if sourceObject == "" {
					return "", records.ErrInvalid
				}
				if err := t.allow(sourceObject, "read"); err != nil {
					return "", err
				}
				root, key = sourceObject, path
				usedSource = true
			}
			return t.expressionKind(root, key)
		})
		if err != nil {
			return err
		}
		if sourceObject != "" && !usedSource {
			return records.ErrInvalid
		}
		program = bound
		return nil
	})
	if err != nil {
		return nil, err
	}
	return program, nil
}

// Reuse the query binder for all hops, including the target of an unprojected
// collection. No SQL plan is executed and a source needs no record or draft.
func (t *recordTx) expressionKind(object, key string) (string, error) {
	var plan selection
	c := filterCompiler{tx: t, object: object, plan: &plan, args: &plan.args, joins: make(map[string]pathSource)}
	_, kind, _, err := c.aggregateInput(key, false)
	if err != nil || kind != "" {
		return kind, err
	}
	v, err := c.resolve(key)
	return v.kind, err
}
