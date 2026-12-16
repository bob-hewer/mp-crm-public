package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

const (
	maxSchemaFields   = 32
	maxSchemaIndexes  = 16
	schemaPageSize    = 256
	maxSchemaRestarts = 2
)

type schemaPlan struct {
	stage   schema.Stage
	indexes []schema.StageIndex
	fields  []calculationStep
	inputs  []string
}

func (p schemaPlan) prepared(count int) *schema.Stage {
	stage := p.stage
	if count > 0 {
		stage.Indexes = p.indexes[:count]
	}
	return &stage
}

var (
	errSchemaUnsupported = errors.New("unsupported background schema change")
	errSchemaLimit       = errors.New("background schema plan exceeds limits")
)

func (s *Service) QueueSchemaChange(ctx context.Context, actor access.Principal, active, next *metadata.Catalog, change publication.SchemaChange) (jobs.Job, error) {
	if active.Digest() != change.Base || next.Digest() != change.Target || len(change.Objects) == 0 {
		return jobs.Job{}, metadata.ErrRevisionConflict
	}
	_, err := compileSchemaPlan(ctx, active, next)
	payload, marshalErr := json.Marshal(change)
	if marshalErr != nil {
		return jobs.Job{}, metadata.ErrInvalidChange
	}
	if len(payload) > maxJobJSON {
		err = errSchemaLimit
	}
	if errors.Is(err, errSchemaUnsupported) || errors.Is(err, errSchemaLimit) {
		code := "schema_plan_unsupported"
		var params map[string]any
		if errors.Is(err, errSchemaLimit) {
			code = "schema_plan_limit"
			params = map[string]any{"maxFields": maxSchemaFields, "maxIndexes": maxSchemaIndexes, "maxBytes": maxJobJSON}
		}
		return jobs.Job{}, metadata.AtObjectSource(sortedKeys(change.Objects)[0], metadata.InvalidSetting(code, params, metadata.ErrInvalidChange))
	}
	if err != nil {
		return jobs.Job{}, err
	}
	var job jobs.Job
	err = pgx.BeginFunc(ctx, s.sessionPool, func(tx pgx.Tx) error {
		if err := requireSettings(ctx, tx, func() *metadata.Catalog { return active }, actor, "metadata", "update", records.ErrForbidden); err != nil {
			return err
		}
		if err := requireProtectionEditor(ctx, tx, actor, active, next); err != nil {
			return err
		}
		var err error
		job, err = EnqueueJobTx(ctx, tx, jobs.Request{Group: bulk.Group, Kind: publication.SchemaPlanKind, SubjectID: actor.SubjectID, DedupKey: change.Base + change.Target, Payload: payload})
		if errors.Is(err, jobs.ErrInvalid) || errors.Is(err, jobs.ErrConflict) {
			return metadata.ErrInvalidChange
		}
		return err
	})
	return job, err
}

// Recompile at every checkpoint. No executable SQL or physical identifiers
// travel in the job payload. The same transition rules apply as on a save.
func compileSchemaPlan(ctx context.Context, active, next *metadata.Catalog) (schemaPlan, error) {
	var plan schemaPlan
	if !next.HasSameACLOverrides(active) {
		return plan, records.ErrForbidden
	}
	before, err := schema.Project(active)
	if err != nil {
		return plan, err
	}
	prior := active.Definitions()
	definition, err := json.Marshal(prior)
	if err != nil {
		return plan, err
	}
	for object, o := range next.Definitions().Objects {
		if o.Archived() != prior.Objects[object].Archived() || o.Deleted() != prior.Objects[object].Deleted() {
			return plan, errSchemaUnsupported
		}
		for key, f := range o.Fields {
			previous := prior.Objects[object].Fields[key]
			if reflect.DeepEqual(previous, f) {
				continue
			}
			calc, _ := next.Computation(object, key)
			old, _ := active.Computation(object, key)
			if previous.Inactive() != f.Inactive() || f.Type == "auto_number" || f.Type == "uuid" || calc.Numerator.Tag != "" || old.Numerator.Tag != "" {
				return plan, errSchemaUnsupported
			}
		}
	}
	err = schema.Publish(ctx, next, active.Digest(), func(_ context.Context, pub schema.Publication) (string, error) {
		if err := pub.CheckTransition(definition, pub.Definition); err != nil {
			return "", err
		}
		if _, err := pub.PrepareColumns(before, definition, pub.Model); err != nil {
			return "", errors.Join(metadata.ErrInvalidChange, err)
		}
		changes, err := schema.Plan(before, pub.Model)
		if err != nil {
			return "", errors.Join(metadata.ErrInvalidChange, err)
		}
		if err := plan.bindFields(active, next, before, pub.Model); err != nil {
			return "", err
		}
		if err := plan.bindIndexes(changes); err != nil {
			return "", err
		}
		if len(plan.fields)+len(plan.indexes) == 0 {
			return "", errSchemaUnsupported
		}
		if len(plan.fields) > maxSchemaFields || len(plan.indexes) > maxSchemaIndexes {
			return "", errSchemaLimit
		}
		return next.Digest(), nil
	})
	return plan, err
}

func (p *schemaPlan) bindFields(active, next *metadata.Catalog, before, after schema.Model) error {
	staging := map[calculationKey]bool{}
	p.stage.Target = next.Digest()
	for _, step := range changedComputations(next, active) {
		// A declared target may have several columns and requires its field
		// codec. Rebuild such programs during synchronous publication only.
		if len(step.columns) != 0 {
			return errSchemaUnsupported
		}
		table := schema.ObjectTable(step.object)
		columns := []string{schema.AttributeColumn(step.field)}
		if step.mode != "sync" {
			// Existing captures must keep their original value and identity.
			if before.Tables[table][columns[0]] != "" {
				continue
			}
			columns = append(columns, schema.SnapshotColumn(step.field))
		}
		for _, col := range columns {
			if after.Tables[table][col] == "" || after.RequiredColumns(table)[col] || after.References[table][col] != "" {
				return errSchemaUnsupported
			}
			for _, groups := range [][][]string{after.Unique[table], after.Indexes[table], after.Folded[table]} {
				for _, group := range groups {
					if slices.Contains(group, col) {
						return errSchemaUnsupported
					}
				}
			}
			p.stage.Columns = append(p.stage.Columns, schema.StageColumn{Table: table, Name: col, Type: after.Tables[table][col]})
		}
		staging[step.calculationKey] = true
		step.staging = staging
		p.fields = append(p.fields, step)
	}
	// Captures also need a stable initial source, even though later updates
	// intentionally do not propagate along that edge in the live write graph.
	objects := map[string]bool{}
	visited := map[calculationKey]bool{}
	var collect func(calculationKey)
	collect = func(key calculationKey) {
		if visited[key] {
			return
		}
		visited[key] = true
		objects[key.object] = true
		calc, ok := next.Computation(key.object, key.field)
		if !ok {
			return
		}
		for _, dep := range calc.Program.Dependencies {
			path, _ := next.CalculationPath(key.object, dep)
			for part := &path; part != nil; part = part.Projection {
				objects[part.Object] = true
				if part.Target != "" {
					objects[part.Target] = true
				}
				for _, hop := range part.Steps {
					objects[hop.Object] = true
					objects[hop.Target] = true
				}
				if next.HasComputation(part.Object, part.Attribute.Field) {
					collect(calculationKey{part.Object, part.Attribute.Field})
				}
			}
		}
	}
	for key := range staging {
		collect(key)
	}
	// IAM changes need not pass through the record journal.
	if objects["User"] || objects["Role"] {
		return errSchemaUnsupported
	}
	p.inputs = sortedKeys(objects)
	return nil
}

func (p *schemaPlan) bindIndexes(changes []schema.TableChange) error {
	for _, change := range changes {
		if change.Create || len(change.References)+len(change.Unique.Add)+len(change.Unique.Drop)+len(change.Indexes.Drop)+len(change.Folded.Drop) > 0 {
			return errSchemaUnsupported
		}
		for _, column := range change.Columns {
			if column.Required || column.AddType == "" || !slices.Contains(p.stage.Columns, schema.StageColumn{Table: change.Name, Name: column.Name, Type: column.AddType}) {
				return errSchemaUnsupported
			}
		}
		for _, columns := range change.Indexes.Add {
			p.indexes = append(p.indexes, schema.StageIndex{Table: change.Name, Columns: columns})
		}
		for _, columns := range change.Folded.Add {
			p.indexes = append(p.indexes, schema.StageIndex{Table: change.Name, Columns: columns, Folded: true})
		}
	}
	return nil
}
