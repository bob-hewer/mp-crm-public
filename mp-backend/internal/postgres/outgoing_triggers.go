package postgres

import (
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingTrigger struct {
	id, actor string
	revision  int64
	trigger   workflows.Trigger
}

func (t *recordTx) outgoingTriggers(reads *pgx.Batch, objects []string, views bool) map[string][]outgoingTrigger {
	if t.suppressWorkflows || t.workflowDepth >= workflows.MaxDepth {
		return nil
	}
	defs := map[string][]outgoingTrigger{}
	stmt := "SELECT id::text,object_key,revision,trigger,actor::text FROM " + outgoingRules + " WHERE active AND scope='record' AND object_key=ANY($1::text[])"
	if views {
		stmt += ` AND ((trigger->'events') ? 'read' OR (trigger->'conditions') @> '[{"events":["read"]}]'::jsonb)`
	}
	reads.Queue(stmt+" ORDER BY id", objects).
		Query(func(rows pgx.Rows) error {
			for rows.Next() {
				var object string
				var d outgoingTrigger
				if err := rows.Scan(&d.id, &object, &d.revision, &d.trigger, &d.actor); err != nil {
					return err
				}
				defs[object] = append(defs[object], d)
			}
			return rows.Err()
		})
	return defs
}

type outgoingLink struct {
	Revision int64  `json:"revision"`
	Rule     string `json:"rule_id"`
	Record   string `json:"record_id"`
	Source   string `json:"source"`
}

func (t *recordTx) matchOutgoing(batch []*pendingChange, defs map[string][]outgoingTrigger) ([]outgoingLink, error) {
	var links []outgoingLink
	if len(defs) == 0 {
		return nil, nil
	}
	for _, e := range batch {
		for _, d := range defs[e.Object] {
			if e.dateChanged(d.trigger.DateField) {
				if err := t.rescheduleOutgoingDate(d, e); err != nil {
					return nil, err
				}
			}
			// Only an accepted transition may change an existing stage.
			// Prefer its context when a record condition also matches.
			link := outgoingLink{Revision: d.revision, Rule: d.id, Record: e.ID}
			if m := t.pipelines[e.Object]; d.trigger.Pipeline && m != nil && e.Action == "update" && e.After.Columns[m.Field] != nil {
				link.Source = "pipeline"
				links = append(links, link)
				continue
			}
			match, err := t.matchesWorkflowEvent(e, d.trigger)
			if err != nil {
				return nil, err
			}
			if match {
				links = append(links, link)
			}
		}
	}
	return links, nil
}

// Every source enters the delivery queue here. Carry only references and
// the pinned revision, never rendered values or request settings.
// A recipient enabled after a timer was set receives its future ticks,
// but a past tick processed late must not revive an old delivery.
const insertOutgoing = `INSERT INTO mpcrm_jobs.jobs(group_id,kind,subject_id,serial_key,dedup_key,payload)
 SELECT '` + integrations.OutboundGroup + `','` + integrations.OutgoingKind + `',r.actor::text,
 r.id::text||':'||d.destination,r.id::text||':'||s.source_key||':'||d.destination,
 s.ticket || jsonb_build_object('ruleId',r.id,'revision',r.revision,'destination',d.destination)
 FROM outgoing_sources s JOIN ` + outgoingRules + ` r ON r.id=s.rule_id AND s.revision BETWEEN r.trigger_since AND r.revision AND r.active
 CROSS JOIN LATERAL (VALUES ('primary',r.primary_since,r.primary_started),
   ('additional',r.additional_since,r.additional_started)) d(destination,since,started)
 WHERE d.since>0 AND (d.since<=s.revision OR s.due>=d.started)
 ORDER BY s.position,r.id,d.destination DESC`

const enqueueOutgoing = `, outgoing_sources AS (
 SELECT a.rule_id,a.revision,h.event_id AS position,h.event_id::text AS source_key,NULL::timestamptz AS due,
 jsonb_build_object('eventId',h.event_id,'source',a.source) AS ticket
 FROM jsonb_to_recordset($%d::jsonb) AS a(rule_id uuid,record_id uuid,revision bigint,source text)
 JOIN inserted h ON h.record_id=a.record_id
), outgoing AS (` + insertOutgoing + `)`

func (t *recordTx) queueOutgoing(ticket outgoingTicket, key string, due *time.Time) error {
	raw, err := json.Marshal(ticket)
	if err != nil {
		return err
	}
	_, err = t.Exec(t.ctx, `WITH outgoing_sources AS (
 SELECT $1::uuid AS rule_id,$2::bigint AS revision,1 AS position,$3::text AS source_key,$4::jsonb AS ticket,$5::timestamptz AS due)
 `+insertOutgoing, ticket.RuleID, ticket.Revision, key, raw, due)
	return err
}

func (t *recordTx) viewOutgoing(object string) ([]outgoingTrigger, error) {
	var batch pgx.Batch
	defs := t.outgoingTriggers(&batch, []string{object}, true)
	if err := t.SendBatch(t.ctx, &batch).Close(); err != nil {
		return nil, err
	}
	var allowed []outgoingTrigger
	for _, d := range defs[object] {
		eligible, err := t.viewConditions(object, d.trigger)
		if err != nil {
			return nil, err
		}
		if len(eligible) > 0 {
			d.trigger.Conditions = eligible
			allowed = append(allowed, d)
		}
	}
	return allowed, nil
}

func (t *recordTx) notifyOutgoingView(opening *pendingChange, defs []outgoingTrigger) error {
	var version int64
	for _, d := range defs {
		match, err := t.matchesWorkflowEvent(opening, d.trigger)
		if err != nil {
			return err
		}
		if !match {
			continue
		}
		if version == 0 {
			if err := t.QueryRow(t.ctx, "SELECT version FROM "+lifecycle+" WHERE id=$1", opening.ID).Scan(&version); err != nil {
				return err
			}
		}
		ticket := outgoingTicket{RuleID: d.id, Revision: d.revision, Source: "read", RecordID: opening.ID, Version: version}
		if err := t.queueOutgoing(ticket, records.NewID(), nil); err != nil {
			return err
		}
	}
	return nil
}
