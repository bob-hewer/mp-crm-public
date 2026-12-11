package postgres

import (
	"cmp"
	"context"
	"errors"
	"reflect"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const aclObjects = recordNamespace + ".object_acl"
const aclGrants = recordNamespace + ".role_grants"

// IAM's durable installation marker distinguishes an upgrade with no grants
// from loss of one of the accepted stores. A restored installation cannot
// silently acquire permission through a same-named replacement table.
func ensureRecordACL(ctx context.Context, tx pgx.Tx) error {
	var present bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='acl_object_store' AND NOT attisdropped)`, accountRegistration).Scan(&present); err != nil {
		return err
	}
	if !present {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+aclObjects+` (
    object_key text PRIMARY KEY, owner_field text NOT NULL, group_field text NOT NULL);
  CREATE TABLE `+aclGrants+` (
    object_key text NOT NULL REFERENCES `+aclObjects+`(object_key) ON DELETE CASCADE,
    role_id uuid NOT NULL REFERENCES `+objectTable("Role")+`(id) ON DELETE CASCADE,
    action text NOT NULL CHECK(action IN ('read','create','update','delete')),
    scope text NOT NULL CHECK(scope IN ('all','own','group')),
    fields text[] CHECK (array_position(fields,NULL) IS NULL),
    field_access jsonb CHECK(jsonb_typeof(field_access)='object'),
    attribute_access jsonb CHECK(jsonb_typeof(attribute_access)='object'),
    PRIMARY KEY (object_key,role_id,action,scope));
  CREATE INDEX acl_role_users_by_user ON `+edgeTable("Role", "users")+` (target_id,source_id);
  CREATE INDEX acl_group_users_by_user ON `+edgeTable("Group", "users")+` (target_id,source_id);
  ALTER TABLE `+accountRegistration+` ADD COLUMN acl_object_store oid, ADD COLUMN acl_grant_store oid,
    ADD COLUMN acl_revision bigint NOT NULL DEFAULT 1 CHECK(acl_revision>0);
  UPDATE `+accountRegistration+` SET acl_object_store='`+aclObjects+`'::regclass::oid,
    acl_grant_store='`+aclGrants+`'::regclass::oid WHERE singleton;
  ALTER TABLE `+accountRegistration+` ALTER COLUMN acl_object_store SET NOT NULL,
    ALTER COLUMN acl_grant_store SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(acl_object_store=pg_catalog.to_regclass($1)::oid AND
  acl_grant_store=pg_catalog.to_regclass($2)::oid AND acl_revision>0,false) FROM `+accountRegistration+` WHERE singleton`, aclObjects, aclGrants).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("record ACL storage is missing or was replaced")
	}
	return nil
}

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

const grantJSON = `jsonb_build_object('roleId',g.role_id,'action',g.action,'scope',g.scope,'fields',g.fields,'fieldAccess',g.field_access,'attributeAccess',g.attribute_access)`

// The caller authenticates the principal and checks the key's scopes in this
// transaction. Membership and ACL rows come from the very same snapshot.
// Keep ownership and fields paired for each role even when scopes overlap.
func resolveRecordACL(ctx context.Context, tx pgx.Tx, p iam.Principal, object string) (recordACLDecision, error) {
	_, human := humanPrincipal(p)
	var d recordACLDecision
	sql := `WITH groups AS (
 SELECT e.source_id AS id FROM ` + edgeTable("Group", "users") + ` e JOIN ` + lifecycle + ` l ON l.id=e.source_id AND l.deleted_at IS NULL WHERE e.target_id=$1
 ), roles AS (
 SELECT source_id AS id FROM ` + edgeTable("Role", "users") + ` WHERE target_id=$1
 UNION SELECT e.target_id FROM groups m JOIN ` + edgeTable("Group", "roles") + ` e ON e.source_id=m.id
 )
 SELECT $4 AND EXISTS (` + adminQuery() + ` FOR SHARE OF a,u,i),
 ARRAY(SELECT id::text FROM groups ORDER BY id),
 coalesce(o.owner_field,''),coalesce(o.group_field,''),
 coalesce((SELECT jsonb_agg(` + grantJSON + ` ORDER BY g.role_id,g.action,g.scope)
 FROM roles r JOIN ` + lifecycle + ` l ON l.id=r.id AND l.deleted_at IS NULL
 JOIN ` + aclGrants + ` g ON g.role_id=r.id AND g.object_key=$3),'[]'::jsonb)
 FROM (VALUES(1)) anchor(i) LEFT JOIN ` + aclObjects + ` o ON o.object_key=$3`
	err := tx.QueryRow(ctx, sql, p.SubjectID, iam.SystemUserID, object, human).Scan(&d.Admin, &d.Groups, &d.OwnerField, &d.GroupField, &d.Grants)
	return d, err
}

func (t *recordTx) manageACL(object string) error {
	err := lockKeyAdministrator(t.ctx, t.Tx, t.actor)
	if errors.Is(err, iam.ErrKeyForbidden) {
		return records.ErrForbidden
	}
	if err != nil {
		return err
	}
	if _, ok := t.defs.Objects[object]; !ok {
		return records.ErrNotFound
	}
	return nil
}

func (r *RecordRepository) ObjectACL(ctx context.Context, p iam.Principal, object string) (records.ObjectACL, error) {
	var policy records.ObjectACL
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.manageACL(object); err != nil {
			return err
		}
		var err error
		policy, err = t.storedObjectACL(object)
		if err != nil {
			return err
		}
		policy.AvailableScopes = []string{"all"}
		if t.validScopeField(object, policy.OwnerField, "User") {
			policy.AvailableScopes = append(policy.AvailableScopes, "own")
		}
		if t.validScopeField(object, policy.GroupField, "Group") {
			policy.AvailableScopes = append(policy.AvailableScopes, "group")
		}
		return nil
	})
	return policy, err
}

func (t *recordTx) storedObjectACL(object string) (records.ObjectACL, error) {
	var policy records.ObjectACL
	err := t.QueryRow(t.ctx, `SELECT coalesce(o.owner_field,''),coalesce(o.group_field,''),
   coalesce((SELECT jsonb_agg(`+grantJSON+` ORDER BY g.role_id,g.action,g.scope)
   FROM `+aclGrants+` g WHERE g.object_key=$1),'[]'::jsonb)
   FROM (VALUES(1)) anchor(i) LEFT JOIN `+aclObjects+` o ON o.object_key=$1`, object).Scan(&policy.OwnerField, &policy.GroupField, &policy.Grants)
	return policy, err
}

func (r *RecordRepository) ReplaceObjectACL(ctx context.Context, p iam.Principal, object string, policy records.ObjectACL) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.manageACL(object); err != nil {
			return err
		}
		roleIDs, err := t.validateACL(object, policy)
		if err != nil {
			return err
		}
		policy = canonicalACL(policy)
		accepted, err := t.storedObjectACL(object)
		if err != nil {
			return err
		}
		// An unchanged PUT preserves the authorization revision of successful commands.
		if reflect.DeepEqual(accepted, policy) {
			return nil
		}
		if len(roleIDs) > 0 {
			var count int
			if err := t.QueryRow(ctx, `SELECT count(*) FROM `+objectTable("Role")+` r JOIN `+lifecycle+` l USING(id)
   WHERE r.id IN (SELECT unnest($1::text[])::uuid) AND l.deleted_at IS NULL`, roleIDs).Scan(&count); err != nil {
				return err
			}
			if count != len(roleIDs) {
				return records.ErrInvalid
			}
		}
		if _, err := t.Exec(ctx, `INSERT INTO `+aclObjects+` (object_key,owner_field,group_field) VALUES($1,$2,$3)
    ON CONFLICT(object_key) DO UPDATE SET owner_field=excluded.owner_field,group_field=excluded.group_field`, object, policy.OwnerField, policy.GroupField); err != nil {
			return err
		}
		if _, err := t.Exec(ctx, "DELETE FROM "+aclGrants+" WHERE object_key=$1", object); err != nil {
			return err
		}
		if len(policy.Grants) > 0 {
			_, err := t.CopyFrom(ctx, pgx.Identifier{recordNamespace, "role_grants"}, []string{"object_key", "role_id", "action", "scope", "fields", "field_access", "attribute_access"}, pgx.CopyFromSlice(len(policy.Grants), func(i int) ([]any, error) {
				g := policy.Grants[i]
				var id pgtype.UUID
				if err := id.Scan(g.RoleID); err != nil {
					return nil, err
				}
				return []any{object, id, g.Action, g.Scope, g.Fields, g.FieldAccess, g.AttributeAccess}, nil
			}))
			if err != nil {
				return err
			}
		}
		return bumpRecordACLRevision(ctx, t.Tx)
	})
}

// A scope can use a visible, forward identity relation. Audit updates change on
// unrelated edits, so only the immutable creator can serve as an audit owner.
func (t *recordTx) validScopeField(object, field, target string) bool {
	b, ok := t.cat.RelationBinding(object, field)
	if !ok || b.Reversed || b.TargetObject != target || field == "updatedBy" ||
		!records.ReadableField(t.cat, iam.Principal{}, object, field) {
		return false
	}
	f := t.defs.Objects[object].Fields[field]
	if f.Type != "relation" && f.Type != "relation_many" && f.Type != "createdBy" {
		return false
	}
	switch b.OwnerCardinality {
	case "one":
		return t.cat.AttributeUse(object, field+"Id").Visible
	case "many":
		return target == "Group" && t.cat.AttributeUse(object, field+"Ids").Visible
	default:
		return false
	}
}

func (t *recordTx) validateACL(object string, policy records.ObjectACL) ([]string, error) {
	if policy.Grants == nil ||
		(policy.OwnerField != "" && !t.validScopeField(object, policy.OwnerField, "User")) ||
		(policy.GroupField != "" && !t.validScopeField(object, policy.GroupField, "Group")) {
		return nil, records.ErrInvalid
	}
	attributes := map[string]bool{}
	for _, attr := range t.cat.Attributes(object) {
		attributes[attr.Key] = true
	}
	roles := map[string]bool{}
	seen := map[[3]string]bool{}
	for _, g := range policy.Grants {
		key := [3]string{g.RoleID, g.Action, g.Scope}
		if seen[key] || !records.ValidID(g.RoleID) || !slices.Contains([]string{"create", "read", "update", "delete"}, g.Action) {
			return nil, records.ErrInvalid
		}
		seen[key] = true
		if g.Scope != "all" && !(g.Scope == "own" && policy.OwnerField != "") && !(g.Scope == "group" && policy.GroupField != "") {
			return nil, records.ErrInvalid
		}
		fields := map[string]bool{}
		for _, field := range g.Fields {
			if _, exists := t.defs.Objects[object].Fields[field]; !exists || fields[field] {
				return nil, records.ErrInvalid
			}
			fields[field] = true
		}
		for field := range g.FieldAccess {
			if _, ok := t.defs.Objects[object].Fields[field]; !ok {
				return nil, records.ErrInvalid
			}
		}
		for attr := range g.AttributeAccess {
			if !attributes[attr] {
				return nil, records.ErrInvalid
			}
		}
		if g.Action == "delete" && (g.Fields != nil || len(g.FieldAccess) > 0 || len(g.AttributeAccess) > 0) {
			return nil, records.ErrInvalid
		}
		roles[g.RoleID] = true
	}
	return sortedKeys(roles), nil
}

// Grant and allowlist order have no policy meaning. Keep absent and explicit
// empty field lists distinct when comparing policies and writing them to SQL.
func canonicalACL(p records.ObjectACL) records.ObjectACL {
	p.AvailableScopes = nil
	p.Grants = slices.Clone(p.Grants)
	for i := range p.Grants {
		g := &p.Grants[i]
		g.Fields = slices.Clone(g.Fields)
		slices.Sort(g.Fields)
		if len(g.FieldAccess) == 0 {
			g.FieldAccess = nil
		}
		if len(g.AttributeAccess) == 0 {
			g.AttributeAccess = nil
		}
	}
	slices.SortFunc(p.Grants, func(a, b records.RoleGrant) int {
		return cmp.Or(cmp.Compare(a.RoleID, b.RoleID), cmp.Compare(a.Action, b.Action), cmp.Compare(a.Scope, b.Scope))
	})
	return p
}
