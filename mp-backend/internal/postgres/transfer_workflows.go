package postgres

import (
	"errors"
	"reflect"
	"strings"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/core/workflows"
)

// Restore through the native authoring contract inside the archive transaction.
// In particular, a draft diverging from its pinned publication must stay a draft.
func (t *recordTx) restoreWorkflows(sections map[string][]byte) error {
	plans, err := transfer.ConvertWorkflows(sections)
	if err != nil {
		return err
	}
	visits, err := transfer.PipelineVisits(sections)
	if err != nil {
		return err
	}
	repo := &RecordRepository{transaction: t}
	active := map[string]workflows.Definition{}
	for _, plan := range plans {
		if err := t.restoreWorkflow(repo, plan); err != nil {
			if errors.Is(err, records.ErrInvalid) {
				return transfer.SectionError("legacy_workflow")
			}
			return err
		}
		if plan.Active {
			active[plan.Key] = plan.Versions[len(plan.Versions)-1]
		}
	}
	for section := range sections {
		object, ok := strings.CutPrefix(section, "pipeline:")
		if !ok {
			continue
		}
		model := t.pipelines[object]
		if model == nil {
			return transfer.SectionError("legacy_pipeline")
		}
		for _, graph := range model.Variants() {
			for _, edge := range graph.Transitions {
				for _, binding := range edge.Automations {
					d := active[binding.Key]
					if !d.Trigger.Pipeline || d.Object != object {
						return transfer.SectionError("legacy_workflow")
					}
				}
			}
		}
		if err := checkPipelineCapacity(t.ctx, t.Tx, object, model); err != nil {
			return err
		}
	}
	// No transition command is executed here: the source already contains
	// the results of effects and running hooks again would duplicate writes.
	for _, v := range visits {
		model := t.pipelines[v.Object]
		if model != nil && v.Pipeline != "" {
			model = model.Select(v.Pipeline)
		}
		if model == nil || model.Field != v.Field || model.Stages[v.Stage].Kind == "" {
			return transfer.SectionError("legacy_pipeline")
		}
		tag, err := t.Exec(t.ctx, `INSERT INTO `+pipelineVisits+`(object_key,field_key,record_id,stage,entered_at,exited_at,pipeline_key,origin)
 SELECT $1,$2,o.id,$4,$5,$6,$7,$8 FROM `+objectTable(v.Object)+` o JOIN `+lifecycle+` l USING (id)
 WHERE o.id=$3 AND ($6::timestamptz IS NOT NULL OR (l.deleted_at IS NULL AND o.`+attr(v.Field)+`=$4))`, v.Object, v.Field, v.ID, v.Stage, v.Entered, v.Exited, v.Pipeline, v.Origin)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return transfer.SectionError("legacy_pipeline")
		}
	}
	return nil
}

func (t *recordTx) restoreWorkflow(repo *RecordRepository, plan transfer.RestoredWorkflow) error {
	var draft workflows.Draft
	for _, version := range plan.Versions {
		saved, err := repo.SaveWorkflow(t.ctx, t.actor, plan.Key, workflows.Draft{Definition: version, Revision: draft.Revision})
		if err != nil {
			return err
		}
		draft, err = repo.PublishWorkflow(t.ctx, t.actor, plan.Key, saved.Revision, true)
		if err != nil {
			return err
		}
	}
	if draft.Published != 0 && !plan.Active {
		var err error
		draft, err = repo.PublishWorkflow(t.ctx, t.actor, plan.Key, draft.Revision, false)
		if err != nil {
			return err
		}
	}
	if !reflect.DeepEqual(draft.Definition, plan.Draft) {
		_, err := repo.SaveWorkflow(t.ctx, t.actor, plan.Key, workflows.Draft{Definition: plan.Draft, Revision: draft.Revision})
		return err
	}
	return nil
}
