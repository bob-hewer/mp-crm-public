package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (r *RecordRepository) Profile(ctx context.Context, p iam.Principal) (iam.Profile, error) {
	var view iam.Profile
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		view, err = t.profile(false)
		return err
	})
	return view, err
}

// This dedicated self-service command shares the record transaction, audit
// version, journal and computation graph. It cannot issue generic User writes.
func (r *RecordRepository) UpdateProfile(ctx context.Context, p iam.Principal, change iam.ProfileChange) (iam.Profile, error) {
	name, err := change.DisplayName()
	if err != nil {
		return iam.Profile{}, err
	}
	var view iam.Profile
	err = r.runMutation(ctx, p, "User", func(t *recordTx) error {
		current, err := t.profile(true)
		if err != nil {
			return err
		}
		if current.Version != change.Version {
			return records.ErrVersionConflict
		}
		if current.Name == name {
			view = current
			return nil
		}
		ref := records.Ref{Object: "User", ID: current.SubjectID}
		event := t.trackChange(ref)
		event.Before.Columns["name"], err = json.Marshal(current.Name)
		if err != nil {
			return err
		}
		event.After.Columns["name"] = nil
		if _, err := t.Exec(ctx, "UPDATE "+accountUsers+" SET "+attr("name")+"=$2,"+attr("updatedAt")+"=transaction_timestamp(),"+attr("updatedById")+"=$1 WHERE id=$1", ref.ID, name); err != nil {
			return err
		}
		if err := t.bumpRecords("User", []string{ref.ID}); err != nil {
			return err
		}
		dirty := dirtyInputs{}
		for _, key := range []string{"name", "updatedAt", "updatedBy"} {
			dirty.add(ref, key)
		}
		if err := t.refreshDirty(map[records.Ref]bool{ref: true}, dirty, nil); err != nil {
			return err
		}
		view = current
		view.Name = name
		view.Version++
		return nil
	})
	if err != nil {
		return iam.Profile{}, err
	}
	return view, nil
}

func (t *recordTx) profile(forUpdate bool) (iam.Profile, error) {
	var view iam.Profile
	id, ok := humanPrincipal(t.actor)
	if !ok {
		return view, iam.ErrInvalidCredential
	}
	stmt := `SELECT u.id::text,u.` + attr("login") + `,u.` + attr("name") + `,coalesce(c.email,''),coalesce(l.version,1)
  FROM ` + activeHuman + ` LEFT JOIN ` + lifecycle + ` l ON l.id=u.id WHERE u.id=$1 AND u.id<>$2`
	if forUpdate {
		stmt += " FOR NO KEY UPDATE OF u FOR SHARE OF c,i"
	}
	err := t.QueryRow(t.ctx, stmt, id, iam.SystemUserID).Scan(&view.SubjectID, &view.Login, &view.Name, &view.Email, &view.Version)
	if errors.Is(err, pgx.ErrNoRows) {
		return iam.Profile{}, iam.ErrInvalidCredential
	}
	return view, err
}
