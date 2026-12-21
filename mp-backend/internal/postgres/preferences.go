package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/iam"
)

const preferenceStore = accountNamespace + ".preferences"

// The registration seal remembers the physical store. Losing it must not
// silently reset every account's settings on the next catalog publication.
func reconcilePreferences(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='preferences_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+preferenceStore+`(
    section text NOT NULL,
    user_id uuid REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
    format_version bigint NOT NULL CHECK(format_version BETWEEN 1 AND 9007199254740991),
    revision bigint NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
    digest bytea NOT NULL CHECK(octet_length(digest)=32),
    settings json NOT NULL CHECK(json_typeof(settings)='object'),
    UNIQUE NULLS NOT DISTINCT(section,user_id));
  ALTER TABLE `+accountRegistration+` ADD COLUMN preferences_store oid;
  UPDATE `+accountRegistration+` SET preferences_store='`+preferenceStore+`'::regclass::oid WHERE singleton;
  ALTER TABLE `+accountRegistration+` ALTER COLUMN preferences_store SET NOT NULL`); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO `+preferenceStore+`(section,format_version,revision,settings,digest) VALUES($1,1,0,'{}',sha256('{}'::bytea))`, preferences.Theme); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT preferences_store=pg_catalog.to_regclass($1)::oid
 AND EXISTS(SELECT FROM `+preferenceStore+` WHERE section=$2 AND user_id IS NULL AND format_version>0)
 FROM `+accountRegistration+` WHERE singleton`, preferenceStore, preferences.Theme).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("missing or replaced preferences store")
	}
	// Existing installations may predate the workspace section. Record the
	// migration once so that losing its defaults later fails publication.
	var workspaceInstalled, openingMigrated bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='workspace_preferences_installed' AND NOT attisdropped),
 EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='card_opening_migrated' AND NOT attisdropped)`, accountRegistration).Scan(&workspaceInstalled, &openingMigrated); err != nil {
		return err
	}
	if !workspaceInstalled {
		if _, err := tx.Exec(ctx, `INSERT INTO `+preferenceStore+`(section,format_version,revision,settings,digest) VALUES($1,1,0,'{}',sha256('{}'::bytea))`, preferences.Workspace); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `ALTER TABLE `+accountRegistration+`
 ADD COLUMN workspace_preferences_installed boolean NOT NULL DEFAULT true CHECK (workspace_preferences_installed)`); err != nil {
			return err
		}
	}
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+preferenceStore+` WHERE section=$1 AND user_id IS NULL)`, preferences.Workspace).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("missing workspace defaults")
	}
	if !openingMigrated {
		// The catalog supplies all four defaults, even for objects with no
		// stored preference. Retire the old shared source rules atomically
		// with the marker, preserving other JSON values and personal widths.
		if _, err := tx.Exec(ctx, `WITH workspace AS (
 SELECT settings FROM `+preferenceStore+` WHERE section=$1 AND user_id IS NULL FOR UPDATE
), entries AS (
 SELECT key, value, key ~ '^recordOpening[.][A-Z][A-Za-z0-9]{0,127}$' AS obsolete
 FROM workspace, json_each(settings)
), cleaned AS (
 SELECT COALESCE(json_object_agg(key, value) FILTER (WHERE NOT obsolete), '{}'::json)::text AS payload
 FROM entries HAVING bool_or(obsolete)
)
UPDATE `+preferenceStore+` SET settings=payload::json, digest=sha256(convert_to(payload,'UTF8')), revision=revision+1
 FROM cleaned WHERE section=$1 AND user_id IS NULL`, preferences.Workspace); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `ALTER TABLE `+accountRegistration+`
 ADD COLUMN card_opening_migrated boolean NOT NULL DEFAULT true CHECK (card_opening_migrated)`)
		return err
	}
	return nil
}

func (r *AccountRepository) WithPreferenceCache(cache preferences.Cache) *AccountRepository {
	configured := *r
	configured.preferences = cache
	return &configured
}

// Each read checks the current human identity, administrator grant and both
// revisions in one SQL snapshot. A warm read never fetches the JSON columns.
var preferenceQuery = ` FROM ` + activeHuman + `
 JOIN ` + preferenceStore + ` d ON d.section=$2 AND d.user_id IS NULL
 LEFT JOIN ` + preferenceStore + ` s ON s.section=d.section AND s.user_id=u.id AND s.format_version=d.format_version
 LEFT JOIN ` + administrators + ` a ON a.user_id=u.id
 WHERE u.id=$1`

func (r *AccountRepository) readPreferences(ctx context.Context, db rowReader, p iam.Principal, section preferences.Section, cache preferences.Cache) (preferences.Snapshot, error) {
	var view preferences.Snapshot
	id, ok := humanPrincipal(p)
	if !ok {
		return view, iam.ErrInvalidCredential
	}
	if !section.Valid() {
		return view, preferences.ErrInvalid
	}
	selectSQL := `SELECT d.format_version,d.revision,COALESCE(s.revision,0),a.user_id IS NOT NULL,`
	var shared, own []byte
	var digest string
	var roles []string
	dest := []any{&view.Defaults.FormatVersion, &view.Defaults.Revision, &view.Personal.Revision, &view.CanManage, &shared, &own}
	extra := ""
	if section == preferences.Workspace && r.catalog != nil {
		extra = `,(SELECT acl_revision FROM ` + accountRegistration + ` WHERE singleton),
 (SELECT digest FROM mpcrm_data.publication_state WHERE singleton),
 CASE WHEN a.user_id IS NULL THEN (` + membershipCTE + ` SELECT ` + membershipRoles + `) END`
		dest = append(dest, &view.ACLRevision, &digest, &roles)
	}
	scan := func(cols string) error {
		err := db.QueryRow(ctx, selectSQL+cols+extra+preferenceQuery, id, section).Scan(dest...)
		if errors.Is(err, pgx.ErrNoRows) {
			return iam.ErrInvalidCredential
		}
		// Redis holds documents only. Recompute menu hints on a cache hit
		// and replace them if a cache miss reads a more recent SQL snapshot.
		view.AdminActions = nil
		if err == nil && !view.CanManage && len(roles) > 0 {
			view.AdminActions = r.workspaceActions(digest, roles)
		}
		return err
	}
	if cache != nil {
		if err := scan("d.digest,s.digest"); err != nil {
			return view, err
		}
		keys := preferenceKeys(section, p, view, shared, own)
		if payloads, hit := cachedPreferences(ctx, cache, keys); hit {
			shared = payloads[0]
			own = nil
			if len(payloads) > 1 {
				own = payloads[1]
			}
			return decodePreferences(view, shared, own)
		}
	}
	// Re-read the complete snapshot on a miss. A concurrent update can make
	// a newer revision visible, so compute the cache keys from this read.
	if err := scan("d.settings::text,s.settings::text"); err != nil {
		return view, err
	}
	if cache != nil {
		a, b := sha256.Sum256(shared), sha256.Sum256(own)
		keys := preferenceKeys(section, p, view, a[:], b[:])
		bounded, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer cancel()
		_ = cache.Store(bounded, keys, [][]byte{shared, own}[:len(keys)])
	}
	return decodePreferences(view, shared, own)
}

func (r *AccountRepository) workspaceActions(digest string, roles []string) map[string][]string {
	catalog := r.catalog()
	if catalog == nil || catalog.Digest() != digest {
		return nil
	}
	actor := access.Membership{Roles: assignedRoles(roles)}
	result := map[string][]string{}
	for _, resource := range []string{"jobs", "storage", "metadata", "apiKeys", "actions", "crm", "tasks", "audit", "automations", "triggers", "webhooks", "users", "groups", "roles", "sharedFilters", "outgoing", "catalogs", "localization"} {
		for _, action := range []string{"read", "create", "update"} {
			if catalog.AllowsSetting(resource, action, actor) {
				result[resource] = append(result[resource], action)
			}
		}
	}
	return result
}

func preferenceKeys(section preferences.Section, p iam.Principal, view preferences.Snapshot, shared, own []byte) []preferences.CacheKey {
	keys := []preferences.CacheKey{{Section: section, Revision: view.Defaults.Revision, Digest: [32]byte(shared)}}
	if view.Personal.Revision != 0 {
		keys = append(keys, preferences.CacheKey{Section: section, SubjectID: p.SubjectID, Revision: view.Personal.Revision, Digest: [32]byte(own)})
	}
	return keys
}

func cachedPreferences(ctx context.Context, cache preferences.Cache, keys []preferences.CacheKey) ([][]byte, bool) {
	bounded, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer cancel()
	values, err := cache.Load(bounded, keys)
	if err != nil || len(values) != len(keys) {
		return nil, false
	}
	for i, key := range keys {
		if sha256.Sum256(values[i]) != key.Digest {
			return nil, false
		}
	}
	return values, true
}

func decodePreferences(view preferences.Snapshot, shared, own []byte) (preferences.Snapshot, error) {
	if err := json.Unmarshal(shared, &view.Defaults.Values); err != nil {
		return view, err
	}
	view.Personal.Values = preferences.Values{}
	if own != nil {
		if err := json.Unmarshal(own, &view.Personal.Values); err != nil {
			return view, err
		}
	}
	return view, nil
}

func (r *AccountRepository) ReadPreferences(ctx context.Context, p iam.Principal, section preferences.Section) (preferences.Snapshot, error) {
	return r.readPreferences(ctx, r.pool, p, section, r.preferences)
}

func (r *AccountRepository) SaveDefaults(ctx context.Context, p iam.Principal, section preferences.Section, d preferences.Defaults) (preferences.Snapshot, error) {
	var view preferences.Snapshot
	if !section.Valid() || d.FormatVersion < 1 || d.FormatVersion > preferences.MaxRevision || d.Revision < 0 || d.Revision >= preferences.MaxRevision || d.Values.Validate() != nil {
		return view, preferences.ErrInvalid
	}
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockAdministrator(ctx, tx, p, access.ErrForbidden); err != nil {
			return err
		}
		payload, err := json.Marshal(d.Values)
		if err != nil {
			return preferences.ErrInvalid
		}
		tag, err := tx.Exec(ctx, `UPDATE `+preferenceStore+` SET settings=$3::text::json,digest=sha256(convert_to($3::text,'UTF8')), revision=revision+1,format_version=$4
 WHERE section=$1 AND user_id IS NULL AND revision=$2`, section, d.Revision, string(payload), d.FormatVersion)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return preferences.ErrConflict
		}
		if err := signalSettings(ctx, tx); err != nil {
			return err
		}
		view, err = r.readPreferences(ctx, tx, p, section, nil)
		return err
	})
	return view, err
}

func (r *AccountRepository) SavePersonal(ctx context.Context, p iam.Principal, section preferences.Section, baseRevision int64, personal preferences.Personal) (preferences.Snapshot, error) {
	var view preferences.Snapshot
	id, ok := humanPrincipal(p)
	if !ok {
		return view, iam.ErrInvalidCredential
	}
	if !section.Valid() || personal.Revision < 0 || personal.Revision >= preferences.MaxRevision || baseRevision < 0 || baseRevision > preferences.MaxRevision || personal.Values.Validate() != nil {
		return view, preferences.ErrInvalid
	}
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := authorizePrincipal(ctx, tx, p, ""); err != nil {
			return err
		}
		// Concurrent personal changes may share this lock. A defaults change
		// cannot slip between checking the base and committing the override.
		var revision, format int64
		if err := tx.QueryRow(ctx, `SELECT revision,format_version FROM `+preferenceStore+` WHERE section=$1 AND user_id IS NULL FOR SHARE`, section).Scan(&revision, &format); err != nil {
			return err
		}
		if revision != baseRevision {
			return preferences.ErrConflict
		}
		// Revision zero means no row yet. Keeping a row after reset prevents
		// a stale initial write from recreating cleared preferences.
		stmt := `UPDATE ` + preferenceStore + ` SET settings=$3::text::json,digest=sha256(convert_to($3::text,'UTF8')),revision=revision+1
 WHERE section=$1 AND user_id=$2 AND revision=$4 AND format_version=$5`
		if personal.Revision == 0 {
			stmt = `INSERT INTO ` + preferenceStore + ` AS current_prefs(section,user_id,settings,revision,format_version,digest)
 VALUES($1,$2,$3::text::json,$4::bigint+1,$5,sha256(convert_to($3::text,'UTF8'))) ON CONFLICT(section,user_id) DO UPDATE
 SET format_version=excluded.format_version,settings=excluded.settings,digest=excluded.digest,revision=1
 WHERE current_prefs.format_version<>excluded.format_version`
		}
		payload, err := json.Marshal(personal.Values)
		if err != nil {
			return preferences.ErrInvalid
		}
		tag, err := tx.Exec(ctx, stmt, section, id, string(payload), personal.Revision, format)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return preferences.ErrConflict
		}
		if err := signalSettings(ctx, tx); err != nil {
			return err
		}
		view, err = r.readPreferences(ctx, tx, p, section, nil)
		return err
	})
	return view, err
}

func signalSettings(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, "NOTIFY mpcrm_collaboration_changes, 'settings'")
	return err
}
