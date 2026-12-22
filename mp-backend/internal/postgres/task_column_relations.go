package postgres

import (
	"maps"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

func (in *ruleInputs) relatedMatch(ref records.Ref, test expressions.RelatedPredicate) (bool, error) {
	members, err := in.links(ref, test.Field)
	if err != nil || len(members) == 0 {
		return false, err
	}
	binding, _ := in.t.cat.RelationBinding(ref.Object, test.Field)
	for _, member := range members {
		if !in.linkAllowed(member, binding.InverseFor(member.Object)) {
			return false, records.ErrForbidden
		}
	}
	fields := map[string]bool{}
	for _, path := range test.Filter.Inputs {
		if len(path.Steps) > 0 {
			fields[path.Steps[0].Link.Field] = true
		} else if path.Attribute.Storage == "reference" {
			fields[path.Attribute.Field] = true
		}
	}
	for _, field := range sortedKeys(fields) {
		if err := in.loadLinks(members, field); err != nil {
			return false, err
		}
	}
	scoped := *in
	if fields["stage"] {
		if err := scoped.inferRelatedStages(members); err != nil {
			return false, err
		}
	}
	match := false
	for _, member := range members {
		// Evaluate the entire filter on this member. Even after a match,
		// a later member may have a protected operand.
		result, err := scoped.evaluateInputs(member, records.Ref{}, test.Filter, nil)
		if err != nil {
			return false, err
		}
		if result == expressions.Unknown {
			return false, records.ErrForbidden
		}
		match = match || result == expressions.True
	}
	return match, nil
}

// Resolve missing stages from the proposed board and status, just as in a
// move. Keep the inferred links local to this predicate. Other rules and
// subsequent writes must continue to see the physical stage assignment.
func (in *ruleInputs) inferRelatedStages(members []records.Ref) error {
	var unplaced []records.Ref
	for _, ref := range members {
		if len(in.members[endpoint{ref, "stage"}]) == 0 {
			unplaced = append(unplaced, ref)
		}
	}
	if len(unplaced) == 0 {
		return nil
	}
	if err := in.loadLinks(unplaced, "board"); err != nil {
		return err
	}
	var ids, boards, statuses []string
	for _, ref := range unplaced {
		if board := in.members[endpoint{ref, "board"}]; len(board) > 0 {
			if !in.fieldReadable(ref, "status") {
				return records.ErrForbidden
			}
			status, _ := in.values[ref]["status"].(string)
			ids = append(ids, ref.ID)
			boards = append(boards, board[0].ID)
			statuses = append(statuses, status)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := in.t.Query(in.t.ctx, "SELECT e.id,coalesce("+taskColumnSQL("NULL", "e.board", "e.status")+",'') FROM unnest($1::text[], $2::text[]::uuid[], $3::text[]) e(id,board,status)", ids, boards, statuses)
	if err != nil {
		return err
	}
	in.members = maps.Clone(in.members)
	var stages []records.Ref
	var id, stage string
	_, err = pgx.ForEachRow(rows, []any{&id, &stage}, func() error {
		if stage != "" {
			target := records.Ref{Object: "TaskStage", ID: stage}
			stages = append(stages, target)
			in.members[endpoint{records.Ref{Object: "Task", ID: id}, "stage"}] = []records.Ref{target}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if err := in.load(stages); err != nil {
		return err
	}
	for _, ref := range stages {
		if !in.linkAllowed(ref, "board") || !in.fieldReadable(ref, "outcome") || !in.fieldReadable(ref, "position") {
			return records.ErrForbidden
		}
	}
	return nil
}
