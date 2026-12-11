package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func recordACLRevision(ctx context.Context, tx pgx.Tx) (int64, error) {
	var n int64
	err := tx.QueryRow(ctx, "SELECT acl_revision FROM "+accountRegistration+" WHERE singleton").Scan(&n)
	return n, err
}

func bumpRecordACLRevision(ctx context.Context, tx pgx.Tx) error {
	tag, err := tx.Exec(ctx, "UPDATE "+accountRegistration+" SET acl_revision=acl_revision+1 WHERE singleton")
	if err == nil && tag.RowsAffected() != 1 {
		return records.ErrUnavailable
	}
	return err
}

type recordACLDecision struct {
	Admin  bool
	Groups []string
	records.ObjectACL
}

type actorMembership struct {
	admin  bool
	groups []string
	roles  map[string]bool
}

// Membership is transactional CRM data. Only the authenticated user's active
// groups and roles cross this boundary. Policy comes from the pinned catalog.
func loadActorMembership(ctx context.Context, tx pgx.Tx, p iam.Principal) (*actorMembership, error) {
	_, human := humanPrincipal(p)
	query := `WITH groups AS (
 SELECT e.source_id AS id FROM ` + edgeTable("Group", "users") + ` e JOIN ` + lifecycle + ` l ON l.id=e.source_id AND l.deleted_at IS NULL WHERE e.target_id=$1
 ), roles AS (
 SELECT source_id AS id FROM ` + edgeTable("Role", "users") + ` WHERE target_id=$1
 UNION SELECT e.target_id FROM groups m JOIN ` + edgeTable("Group", "roles") + ` e ON e.source_id=m.id
 )
 SELECT $3 AND EXISTS (` + adminQuery() + ` FOR SHARE OF a,u,i),
 ARRAY(SELECT id::text FROM groups ORDER BY id),
 ARRAY(SELECT r.id::text FROM roles r JOIN ` + lifecycle + ` l ON l.id=r.id AND l.deleted_at IS NULL)`
	var m actorMembership
	var roleIDs []string
	if err := tx.QueryRow(ctx, query, p.SubjectID, iam.SystemUserID, human).Scan(&m.admin, &m.groups, &roleIDs); err != nil {
		return nil, err
	}
	m.roles = make(map[string]bool, len(roleIDs))
	for _, id := range roleIDs {
		m.roles[id] = true
	}
	return &m, nil
}

func (t *recordTx) decision(object string) (recordACLDecision, error) {
	if d, ok := t.decisions[object]; ok {
		return d, nil
	}
	if t.membership == nil {
		m, err := loadActorMembership(t.ctx, t.Tx, t.actor)
		if err != nil {
			return recordACLDecision{}, err
		}
		t.membership = m
	}
	m := t.membership
	roles := m.roles
	if m.admin {
		roles = nil
	}
	policy, ok := t.cat.RecordACL(object, roles)
	if !ok {
		return recordACLDecision{}, records.ErrNotFound
	}
	d := recordACLDecision{Admin: m.admin, Groups: m.groups, ObjectACL: policy}
	t.decisions[object] = d
	return d, nil
}

func validatePolicyRoles(ctx context.Context, tx pgx.Tx, roleIDs map[string]bool, live bool) error {
	if len(roleIDs) == 0 {
		return nil
	}
	sql := "SELECT count(*) FROM " + objectTable("Role") + " r"
	if live {
		sql += " JOIN " + lifecycle + " l ON l.id=r.id AND l.deleted_at IS NULL"
	}
	var count int
	if err := tx.QueryRow(ctx, sql+" WHERE r.id IN (SELECT unnest($1::text[])::uuid)", sortedKeys(roleIDs)).Scan(&count); err != nil {
		return err
	}
	if count != len(roleIDs) {
		return records.ErrInvalid
	}
	return nil
}

// The common publication lock conflicts with record writes. Grant references
// and administrator status are checked before the candidate can be accepted.
func validateAdminPolicy(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, p iam.Principal, object string) error {
	err := lockKeyAdministrator(ctx, tx, p)
	if errors.Is(err, iam.ErrKeyForbidden) {
		return records.ErrForbidden
	}
	if err != nil {
		return err
	}
	acl, ok := c.ObjectACL(object)
	if !ok {
		return records.ErrNotFound
	}
	ids := map[string]bool{}
	for _, grant := range acl.Grants {
		ids[grant.RoleID] = true
	}
	return validatePolicyRoles(ctx, tx, ids, true)
}
