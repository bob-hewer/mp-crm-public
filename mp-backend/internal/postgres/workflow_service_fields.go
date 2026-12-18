package postgres

import (
	"context"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Keep step codecs pinned to the very same catalog revision and transaction.
// A service column changes only field visibility. All ordinary record checks,
// including row and attribute grants and optimistic locking, still apply.
func (m *recordModel) prepareWorkflowFields() {
	cat := m.cat.ForWorkflowSteps()
	if cat == m.cat {
		return
	}
	view := *m
	view.cat = cat
	view.decoder = records.NewCommandDecoder(cat)
	view.projector = records.NewProjector(cat)
	m.workflow = &view
}

func (t *recordTx) useWorkflowFields() func() {
	previous := t.recordModel
	if t.workflow != nil {
		t.recordModel = t.workflow
	}
	return func() { t.recordModel = previous }
}

// Only disclose availability on the integration contract. Selection still
// checks the field and attribute on each concrete row.
func (t *recordTx) externalServiceKeys(object string) []string {
	if t.actor.KeyID == "" || t.workflow == nil {
		return nil
	}
	d := t.decisions[object]
	return slices.DeleteFunc(t.cat.ServiceFields(object, true), func(key string) bool {
		return !d.PermitsValue("read", metadata.AnyScope, key, key) || !records.ReadableField(t.workflow.cat, t.actor, object, key)
	})
}

// Only the API key detail response includes _service. Restrict the SQL
// projection itself to opted-in fields, including the row's version fence.
func (t *recordTx) externalServiceValues(object string, row records.Row) error {
	keys := t.externalServiceKeys(object)
	if len(keys) == 0 {
		return nil
	}
	defer t.useWorkflowFields()()
	plan := t.baseSelection(object)
	plan.skipHints = true
	plan.includeAvatar = new(bool)
	plan.fields = map[string]bool{}
	for _, key := range keys {
		plan.fields[key] = true
	}
	plan.from += " AND o.id=" + addArg(&plan.args, row.ID) + " AND l.version=" + addArg(&plan.args, row.Version)
	rows, err := t.loadSelection(object, &plan, false)
	if err == nil && len(rows) == 1 && len(rows[0].Values) > 0 {
		row.Values["_service"] = rows[0].Values
	}
	return err
}

func (r *RecordRepository) WorkflowFields(ctx context.Context, p access.Principal, object string) (out records.WorkflowFields, err error) {
	if p.KeyID != "" {
		return out, records.ErrForbidden
	}
	err = r.run(ctx, p, func(t *recordTx) error {
		editor, err := t.workflowEditor("read")
		if err != nil {
			return err
		}
		if editor == actionEditor {
			return records.ErrForbidden
		}
		canWrite, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		out.Revision = t.cat.Digest()
		out.Add = editor == workflowAdmin && t.cat.CanAddWorkflowField(object)
		out.Fields = map[string]records.FieldDescription{}
		defer t.useWorkflowFields()()
		for _, key := range t.cat.ServiceFields(object, false) {
			field, err := t.describeRecordField(object, key, t.editorFields[object][key], canWrite)
			if err != nil {
				return err
			}
			if len(field.Attributes) > 0 {
				out.Fields[key] = field
			}
		}
		return nil
	})
	return
}
