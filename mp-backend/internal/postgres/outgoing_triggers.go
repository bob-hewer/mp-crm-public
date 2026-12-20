package postgres

import (
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/workflows"
)

type outgoingTrigger struct {
	id       string
	revision int64
	trigger  workflows.Trigger
}

func (t *recordTx) outgoingTriggers(reads *pgx.Batch, objects []string, create bool) map[string][]outgoingTrigger {
	if !create || t.suppressWorkflows || t.workflowDepth >= workflows.MaxDepth {
		return nil
	}
	defs := map[string][]outgoingTrigger{}
	reads.Queue("SELECT id::text,object_key,revision,trigger FROM "+outgoingRules+" WHERE active AND object_key=ANY($1::text[]) ORDER BY id", objects).
		Query(func(rows pgx.Rows) error {
			for rows.Next() {
				var object string
				var d outgoingTrigger
				if err := rows.Scan(&d.id, &object, &d.revision, &d.trigger); err != nil {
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
}

func (t *recordTx) matchOutgoing(batch []*pendingChange, defs map[string][]outgoingTrigger) ([]outgoingLink, error) {
	var links []outgoingLink
	if len(defs) == 0 {
		return nil, nil
	}
	for _, e := range batch {
		for _, d := range defs[e.Object] {
			match, err := t.matchesWorkflowEvent(e, d.trigger)
			if err != nil {
				return nil, err
			}
			if match {
				links = append(links, outgoingLink{d.revision, d.id, e.ID})
			}
		}
	}
	return links, nil
}

// The journal insert is the sole producer, including for replayed writes.
// Store references, never rendered data or request settings, in the queue.
const enqueueOutgoing = `, outgoing AS (
 INSERT INTO mpcrm_jobs.jobs(group_id,kind,subject_id,serial_key,dedup_key,payload)
 SELECT '` + integrations.OutboundGroup + `','` + integrations.OutgoingKind + `',r.actor::text,
 r.id::text||':'||d.destination,r.id::text||':'||h.event_id::text||':'||d.destination,
 json_build_object('ruleId',r.id,'revision',r.revision,'eventId',h.event_id,'destination',d.destination)
 FROM jsonb_to_recordset($%d::jsonb) AS a(rule_id uuid,record_id uuid,revision bigint)
 JOIN inserted h ON h.record_id=a.record_id
 JOIN ` + outgoingRules + ` r ON r.id=a.rule_id AND r.revision=a.revision AND r.object_key=h.object_key AND r.active
 CROSS JOIN LATERAL (VALUES ('primary',r.primary_since),('additional',r.additional_since)) d(destination,since)
 WHERE d.since>0
 ORDER BY h.event_id,r.id,d.destination DESC
)`
