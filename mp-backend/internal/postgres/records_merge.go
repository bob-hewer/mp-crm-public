package postgres

import (
	"context"
	"errors"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

var errMergePreview = errors.New("roll back merge preview")

// Preview exercises the ordinary graph and database checks, but
// discards the entire transaction and all after-commit notifications.
func (r *RecordRepository) Merge(ctx context.Context, p access.Principal, object string, cmd records.MergeCommand) (records.MergeResult, error) {
	if !records.ValidID(cmd.Source.ID) || !records.ValidID(cmd.Target.ID) || cmd.Target.ID == cmd.Source.ID || cmd.Target.Version < 1 || cmd.Source.Version < 1 || r.transaction != nil {
		return records.MergeResult{}, records.ErrInvalid
	}
	if object == "Role" || object == "User" || object == "Group" {
		return records.MergeResult{}, records.ErrForbidden
	}
	var out records.MergeResult
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		result, err := t.mergeRecords(object, cmd)
		if err != nil {
			return err
		}
		out = result
		if !cmd.Confirm {
			return errMergePreview
		}
		return nil
	})
	if err != nil && !errors.Is(err, errMergePreview) {
		return records.MergeResult{}, err
	}
	return out, nil
}

func (t *recordTx) mergeRecords(object string, cmd records.MergeCommand) (records.MergeResult, error) {
	var out records.MergeResult
	repo := RecordRepository{transaction: t}
	keeper := records.Ref{Object: object, ID: cmd.Target.ID}
	other := records.Ref{Object: object, ID: cmd.Source.ID}
	target, err := t.read(keeper)
	if err != nil {
		return out, err
	}
	if err = t.checkAccess(keeper, "update", nil); err != nil {
		return out, err
	}
	source, err := t.read(other)
	trashed := errors.Is(err, records.ErrNotFound)
	if trashed {
		row, e := repo.GetTrash(t.ctx, t.actor, object, other.ID)
		if e != nil {
			return out, e
		}
		source = row.Row
		err = t.checkAccess(other, "restore", nil)
	} else if err == nil {
		err = t.checkAccess(other, "delete", nil)
	}
	if err != nil {
		return out, err
	}
	if source.Version != cmd.Source.Version || target.Version != cmd.Target.Version {
		return out, records.ErrVersionConflict
	}
	// The server owns the incoming side. A second inverse replacement could
	// detach the very rows this operation has just moved.
	for attr := range cmd.Values {
		field, _ := t.cat.RecordInputField(object, attr)
		if binding, ok := t.cat.RelationBinding(object, field); ok && binding.Reversed {
			return out, records.ErrInvalid
		}
	}
	links, err := t.mergeLinks(object, other.ID, keeper.ID)
	if err != nil {
		return out, err
	}
	out = records.MergeResult{Target: target, Source: source, Linked: len(links)}
	if len(links) > 0 {
		if trashed {
			return out, records.ErrConflict
		}
		target, err = repo.Update(t.ctx, t.actor, object, keeper.ID, records.Change{Version: target.Version, Related: links})
		if err != nil {
			if errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) {
				return out, records.ErrConflict
			}
			return out, err
		}
		// An inverse edit may have advanced either endpoint within this transaction.
		source, err = t.read(other)
		if err != nil {
			return out, err
		}
	}
	if !trashed {
		if err = t.changeTrash(object, "delete", map[string]int64{other.ID: source.Version}); err != nil {
			return out, err
		}
		target, err = t.read(keeper)
		if err != nil {
			return out, err
		}
	}
	// Release the former owner's key before assigning it. The submitted values
	// select the fields to keep from either projection, using normal PATCH rules.
	if len(cmd.Values) > 0 {
		target, err = repo.Update(t.ctx, t.actor, object, keeper.ID, records.Change{Version: target.Version, Values: cmd.Values})
		if err != nil {
			return out, err
		}
	} else if trashed {
		return out, records.ErrInvalid
	}
	if cmd.Confirm {
		out.Target = target
		out.Applied = true
	}
	return out, nil
}
