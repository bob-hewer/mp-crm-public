package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func recordACLRevision(ctx context.Context, tx pgx.Tx) (int64, error) {
	var n int64
	err := tx.QueryRow(ctx, "SELECT acl_revision FROM "+accountRegistration+" WHERE singleton").Scan(&n)
	return n, err
}

// An ACL publication uses the existing registration and membership stores.
// Never bootstrap them or scan every business record to change a grant.
func verifyPolicyStores(ctx context.Context, tx pgx.Tx) error {
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT record_lifecycle_store=$1::regclass::oid
 AND api_key_store=$2::regclass::oid AND general_role_installed AND role_keys_installed
 AND pending_role_acl_store=$3::regclass::oid
 AND credential_stores=ARRAY[$4::regclass::oid,$5::regclass::oid]
 AND acl_revision>0 AND (SELECT count(*) FROM `+accountRegistration+`)=1
 FROM `+accountRegistration+` WHERE singleton`, lifecycle, recordKeys, pendingRoleACL, accountCredentials, loginAdmissions).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return records.ErrUnavailable
	}
	if err := reconcileSystemUser(ctx, tx, false); err != nil {
		return err
	}
	return verifyGeneralRole(ctx, tx)
}

func bumpRecordACLRevision(ctx context.Context, tx pgx.Tx) error {
	tag, err := tx.Exec(ctx, "UPDATE "+accountRegistration+" SET acl_revision=acl_revision+1 WHERE singleton")
	if err == nil && tag.RowsAffected() != 1 {
		return records.ErrUnavailable
	}
	return err
}

// The workspace projects delegated actions in its existing SQL snapshot.
// Both readers must include group grants and exclude roles awaiting publication.
var membershipCTE = `WITH groups AS (
 SELECT e.source_id AS id FROM ` + edgeTable("Group", "users") + ` e JOIN ` + lifecycle + ` l ON l.id=e.source_id AND l.deleted_at IS NULL WHERE e.target_id=$1
 ), roles AS (
 SELECT source_id AS id FROM ` + edgeTable("Role", "users") + ` WHERE target_id=$1
 UNION SELECT e.target_id FROM groups m JOIN ` + edgeTable("Group", "roles") + ` e ON e.source_id=m.id
 )`

var membershipRoles = `ARRAY(SELECT r.id::text FROM roles r JOIN ` + lifecycle + ` l ON l.id=r.id AND l.deleted_at IS NULL WHERE NOT EXISTS(SELECT FROM ` + pendingRoleACL + ` p WHERE p.role_id=r.id))`

func assignedRoles(ids []string) map[string]bool {
	roles := make(map[string]bool, len(ids))
	for _, id := range ids {
		roles[id] = true
	}
	return roles
}

// Membership is transactional CRM data. Only the authenticated user's active
// groups and roles cross this boundary. Policy comes from the pinned catalog.
func loadActorMembership(ctx context.Context, tx pgx.Tx, p iam.Principal) (*access.Membership, error) {
	_, human := humanPrincipal(p)
	query := membershipCTE + `
 SELECT $3 AND EXISTS (` + adminQuery() + ` FOR SHARE OF a,u,i,c),
 ARRAY(SELECT id::text FROM groups ORDER BY id),` + membershipRoles
	var m access.Membership
	var roleIDs []string
	if err := tx.QueryRow(ctx, query, p.SubjectID, iam.SystemUserID, human).Scan(&m.Administrator, &m.Groups, &roleIDs); err != nil {
		return nil, err
	}
	m.Roles = assignedRoles(roleIDs)
	return &m, nil
}

func (t *recordTx) decision(object string) (metadata.RecordAccess, error) {
	if d, ok := t.decisions[object]; ok {
		return d, nil
	}
	if t.membership == nil {
		m, err := loadActorMembership(t.ctx, t.Tx, t.actor)
		if err != nil {
			return metadata.RecordAccess{}, err
		}
		t.membership = m
	}
	d, ok := t.cat.RecordPermissions(object, *t.membership)
	if !ok {
		return metadata.RecordAccess{}, records.ErrNotFound
	}
	t.decisions[object] = d
	return d, nil
}

// InspectRole uses one live membership and catalog snapshot for the resource,
// the role row and its policies. No metadata-manager access is implied.
func (r *RecordRepository) InspectRole(ctx context.Context, p iam.Principal, key string) (metadata.RoleInspection, error) {
	if _, human := humanPrincipal(p); !human {
		return metadata.RoleInspection{}, records.ErrForbidden
	}
	var out metadata.RoleInspection
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow("Role", "read"); err != nil {
			return err
		}
		if !t.cat.AllowsResource("admin", "roles", "read", *t.membership) {
			return records.ErrForbidden
		}
		plan := t.baseSelection("Role")
		plan.from += " AND o." + attr("key") + "=" + addArg(&plan.args, key)
		var mask metadata.RowScopes
		var id string
		if err := t.QueryRow(ctx, "SELECT o.id::text,"+plan.mask+plan.tables+plan.from, plan.args...).Scan(&id, &mask); err != nil {
			return err
		}
		if !records.ReadableField(t.cat, p, "Role", "key") || !t.decisions["Role"].PermitsValue("read", mask, "key", "key") {
			return records.ErrNotFound
		}
		def, ok := t.cat.RoleDefinition(key)
		if !ok {
			return records.ErrNotFound
		}
		out = metadata.RoleInspection{
			RoleView: metadata.RoleView{Revision: t.cat.Digest(), Definition: def},
			RoleID:   id, Policies: map[string]metadata.ObjectACL{},
		}
		selected := map[string]bool{id: true}
		for object := range t.cat.RecordObjects() {
			if !t.cat.ObjectUse(object).Visible {
				continue
			}
			policy, ok := t.cat.RecordACL(object, selected)
			if ok {
				out.Policies[object] = metadata.CanonicalACL(policy)
			}
		}
		return nil
	})
	if err != nil {
		return metadata.RoleInspection{}, err
	}
	return out, nil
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
	if err := lockAdministrator(ctx, tx, p, records.ErrForbidden); err != nil {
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
