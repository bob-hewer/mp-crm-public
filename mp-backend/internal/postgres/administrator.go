package postgres

import (
	"context"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// The private grant is independent of record roles. Never expose it as a
// general User attribute or allow selecting API or system principals.
func (t *recordTx) administratorGrant(target string) (iam.AdministratorGrant, error) {
	var grant iam.AdministratorGrant
	if err := lockAdministrator(t.ctx, t.Tx, t.actor, access.ErrForbidden); err != nil {
		return grant, err
	}
	if !records.ValidID(target) || target == iam.SystemUserID {
		return grant, records.ErrNotFound
	}
	err := t.QueryRow(t.ctx, `SELECT a.user_id IS NOT NULL,
	 (SELECT acl_revision FROM `+accountRegistration+` WHERE singleton)
	 FROM `+accountUsers+` u JOIN `+accountCredentials+` c ON c.user_id=u.id
	 LEFT JOIN `+administrators+` a ON a.user_id=u.id
	 WHERE u.id=$1 AND u.`+attr("userType")+`='user'`, target).Scan(&grant.Administrator, &grant.ACLRevision)
	return grant, err
}

func (r *RecordRepository) AdministratorGrant(ctx context.Context, actor iam.Principal, target string) (iam.AdministratorGrant, error) {
	var grant iam.AdministratorGrant
	err := r.run(ctx, actor, func(t *recordTx) error {
		var err error
		grant, err = t.administratorGrant(target)
		return err
	})
	return grant, err
}

func (r *RecordRepository) SetAdministrator(ctx context.Context, actor iam.Principal, target string, change iam.AdministratorGrant) error {
	return r.runMutation(ctx, actor, "User", func(t *recordTx) error {
		// Take the same revision lock before any grant row can be locked
		// for deletion. Competing demotions restart on a fresh snapshot.
		if _, err := t.Exec(ctx, "SELECT acl_revision FROM "+accountRegistration+" WHERE singleton FOR UPDATE"); err != nil {
			return err
		}
		grant, err := t.administratorGrant(target)
		if err != nil {
			return err
		}
		if change.ACLRevision != grant.ACLRevision {
			return records.ErrConflict
		}
		if change.Administrator == grant.Administrator {
			return nil
		}
		if change.Administrator {
			_, err = t.Exec(ctx, "INSERT INTO "+administrators+" (user_id) VALUES($1)", target)
		} else {
			// For a different target the locked caller remains active.
			// Self-removal also needs a live successor. Hold their credential
			// against a concurrent block through commit.
			if actor.SubjectID == target {
				var remaining bool
				err := t.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+activeHuman+`
				 JOIN `+administrators+` a ON a.user_id=u.id
				 WHERE u.id<>$1 AND u.id<>$2 FOR SHARE OF a,c)`, target, iam.SystemUserID).Scan(&remaining)
				if err != nil {
					return err
				}
				if !remaining {
					return iam.ErrLastAdministrator
				}
			}
			_, err = t.Exec(ctx, "DELETE FROM "+administrators+" WHERE user_id=$1", target)
		}
		if err != nil {
			return err
		}
		if err := bumpRecordACLRevision(ctx, t.Tx); err != nil {
			return err
		}
		if !change.Administrator {
			if err := withdrawAccountApprovals(ctx, t.Tx, target); err != nil {
				return err
			}
			if err := t.releaseInaccessibleAssignments([]string{target}); err != nil {
				return err
			}
		}
		_, err = t.Exec(ctx, "NOTIFY mpcrm_record_changes")
		return err
	})
}
