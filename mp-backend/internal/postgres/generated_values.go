package postgres

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"

	"github.com/gofrs/uuid/v5"
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

const (
	numberCounters = recordNamespace + ".number_counters"
	recordNumbers  = recordNamespace + ".record_numbers"
)

var generatedDDL = `
CREATE TABLE ` + numberCounters + ` (
 object_key text NOT NULL,field_key text NOT NULL,
 next_value bigint NOT NULL CHECK(next_value BETWEEN 0 AND 9007199254740992),
 PRIMARY KEY(object_key,field_key));
CREATE TABLE ` + returnedNumbers + ` (
 object_key text NOT NULL,field_key text NOT NULL,number bigint NOT NULL,
 PRIMARY KEY(object_key,field_key,number));
CREATE TABLE ` + recordNumbers + ` (
 record_id uuid NOT NULL REFERENCES ` + accountIdentities + ` ON DELETE CASCADE,
 field_key text NOT NULL,number bigint NOT NULL,
 PRIMARY KEY(record_id,field_key));
CREATE TABLE ` + draftReservations + ` (
 owner_scope text NOT NULL,root_object text NOT NULL,draft_id uuid NOT NULL,
 object_key text NOT NULL,node_id uuid NOT NULL,field_key text NOT NULL,
 number bigint,uuid_value uuid,expires_at timestamptz NOT NULL,
 CHECK((number IS NULL)<>(uuid_value IS NULL)),
 PRIMARY KEY(draft_id,node_id,field_key),
 UNIQUE(object_key,field_key,number));
CREATE INDEX ON ` + draftReservations + `(expires_at,draft_id,node_id,field_key);
ALTER TABLE ` + accountRegistration + ` ADD COLUMN generated_stores oid[];`

// A reset counter would silently reissue committed numbers, even for
// purged records. Only a new installation may create these tables.
func reconcileGeneratedValues(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, rebuild bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='generated_stores' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	stores := []string{numberCounters, returnedNumbers, recordNumbers, draftReservations}
	const physicalIDs = `ARRAY(SELECT pg_catalog.to_regclass(name)::oid FROM unnest($1::text[]) name)`
	if !installed {
		if _, err := tx.Exec(ctx, generatedDDL); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE `+accountRegistration+` SET generated_stores=`+physicalIDs+` WHERE singleton`, stores); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `ALTER TABLE `+accountRegistration+` ALTER COLUMN generated_stores SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT generated_stores=`+physicalIDs+` FROM `+accountRegistration+` WHERE singleton`, stores).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("generated value storage was lost or replaced")
	}
	if !rebuild && installed {
		return nil
	}
	generators := generatorPlan(c)
	for _, object := range sortedKeys(generators) {
		for _, g := range generators[object] {
			if g.kind != "uuid" {
				if _, err := tx.Exec(ctx, `INSERT INTO `+numberCounters+` AS c(object_key,field_key,next_value) VALUES($1,$2,$3)
 ON CONFLICT(object_key,field_key) DO UPDATE SET next_value=greatest(c.next_value,excluded.next_value)`, object, g.key, g.start); err != nil {
					return err
				}
			}
			if err := g.backfill(ctx, tx, object); err != nil {
				return err
			}
		}
	}
	return nil
}

type fieldGenerator struct {
	kind, key, prefix, suffix string
	start                     int64
	digits, version           int
}
type generatedValue struct {
	Number *int64
	UUID   string
}

func generatorPlan(c *metadata.Catalog) map[string][]fieldGenerator {
	out := map[string][]fieldGenerator{}
	for object := range c.RecordObjects() {
		keys, _ := c.RecordFields(object)
		for _, key := range keys {
			f, _, _ := c.RecordField(object, key)
			g := fieldGenerator{kind: f.Type, key: key, start: 1, digits: 6, version: 4}
			switch f.Type {
			case "uuid", "auto_number":
				// The catalog validates the setting types and ranges before activation.
				for name, dst := range map[string]any{"prefix": &g.prefix, "suffix": &g.suffix, "version": &g.version, "start": &g.start, "digits": &g.digits} {
					if raw, ok := f.Settings[name]; ok {
						_ = json.Unmarshal(raw, dst)
					}
				}
			case "expression":
				calc, ok := c.Computation(object, key)
				if !ok || calc.Numerator.Tag == "" {
					continue
				}
				g.start, g.digits = calc.Numerator.Start, calc.Numerator.Digits
			default:
				continue
			}
			out[object] = append(out[object], g)
		}
	}
	return out
}

// V1 needs a node identifier. A random multicast node does not disclose
// the host's network address.
var generatedUUIDs = uuid.NewGenWithHWAF(func() (net.HardwareAddr, error) {
	id := make(net.HardwareAddr, 6)
	_, err := rand.Read(id)
	id[0] |= 1
	return id, err
})

func (g fieldGenerator) generate(ctx context.Context, tx pgx.Tx, object string) (generatedValue, error) {
	if g.kind == "uuid" {
		var id uuid.UUID
		var err error
		switch g.version {
		case 1:
			id, err = generatedUUIDs.NewV1()
		case 4:
			id, err = generatedUUIDs.NewV4()
		case 7:
			id, err = generatedUUIDs.NewV7()
		default:
			return generatedValue{}, records.ErrInvalid
		}
		return generatedValue{UUID: id.String()}, err
	}
	// Both paths are transactional. A rejected graph or savepoint rollback
	// cannot leave an invisible gap, and a committed counter never moves back.
	var number int64
	err := tx.QueryRow(ctx, `DELETE FROM `+returnedNumbers+` WHERE object_key=$1 AND field_key=$2 AND number=(
 SELECT number FROM `+returnedNumbers+` WHERE object_key=$1 AND field_key=$2 AND number >= $3
 ORDER BY number LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING number`, object, g.key, g.start).Scan(&number)
	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx, `UPDATE `+numberCounters+` SET next_value=next_value+1
 WHERE object_key=$1 AND field_key=$2 AND next_value<=9007199254740991 RETURNING next_value-1`, object, g.key).Scan(&number)
		if errors.Is(err, pgx.ErrNoRows) {
			return generatedValue{}, records.ErrInvalid
		}
	}
	return generatedValue{Number: &number}, err
}

func (g fieldGenerator) display(v generatedValue) string {
	if g.kind == "uuid" {
		return v.UUID
	}
	return fmt.Sprintf("%s%0*d%s", g.prefix, g.digits, *v.Number, g.suffix)
}

func (g fieldGenerator) persist(ctx context.Context, tx pgx.Tx, ref records.Ref, v generatedValue) error {
	if (v.Number == nil) != (g.kind == "uuid") {
		return records.ErrInvalid
	}
	if g.kind == "expression" {
		_, err := tx.Exec(ctx, `INSERT INTO `+recordNumbers+`(record_id,field_key,number) VALUES($1,$2,$3)`, ref.ID, g.key, v.Number)
		return err
	}
	_, err := tx.Exec(ctx, "UPDATE "+objectTable(ref.Object)+" SET "+attr(g.key)+"=$2 WHERE id=$1", ref.ID, g.display(v))
	return err
}

func (g fieldGenerator) backfill(ctx context.Context, tx pgx.Tx, object string) error {
	missing := "o." + attr(g.key) + " IS NULL"
	var args []any
	if g.kind == "expression" {
		missing = "NOT EXISTS(SELECT FROM " + recordNumbers + " WHERE record_id=o.id AND field_key=$1)"
		args = []any{g.key}
	}
	for {
		rows, err := tx.Query(ctx, "SELECT o.id::text FROM "+objectTable(object)+" o WHERE "+missing+" ORDER BY o."+attr("createdAt")+",o.id LIMIT 250", args...)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, id := range ids {
			v, err := g.generate(ctx, tx, object)
			if err != nil {
				return err
			}
			if err = g.persist(ctx, tx, records.Ref{Object: object, ID: id}, v); err != nil {
				return err
			}
		}
		if len(ids) < 250 {
			return nil
		}
	}
}

func findGenerator(gens []fieldGenerator, key string) (fieldGenerator, bool) {
	i := slices.IndexFunc(gens, func(g fieldGenerator) bool { return g.key == key })
	if i < 0 {
		return fieldGenerator{}, false
	}
	return gens[i], true
}
