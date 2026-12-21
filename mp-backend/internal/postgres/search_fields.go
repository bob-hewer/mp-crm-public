package postgres

import (
	"errors"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/records"
)

type searchPass struct {
	object string
	fields []string
}

// Keep the title order across the entire catalog, then fill the remaining
// places from content. The same offset and byte budget span both passes.
func (t *recordTx) searchPasses(q records.Search) []searchPass {
	var passes, content []searchPass
	for _, object := range slices.Sorted(t.cat.RecordObjects()) {
		passes = append(passes, searchPass{object: object})
		if q.Tag == "" && t.actor.KeyID == "" {
			if fields := t.cat.SearchFields(object); len(fields) > 0 {
				content = append(content, searchPass{object: object, fields: fields})
			}
		}
	}
	return append(passes, content...)
}

func (t *recordTx) matchContent(object, search string, fields []string, plan *selection) (string, error) {
	_, titleHit, err := t.titleMatch(object, search, plan)
	if err == nil {
		// A hidden or NULL title cannot suppress an authorized content match.
		plan.from += " AND " + titleHit + " IS NOT TRUE"
	} else if !errors.Is(err, records.ErrInvalid) {
		return "", err
	}
	var candidates []string
	for i, key := range fields {
		for _, a := range t.editorFields[object][key] {
			guard, err := t.visibleAt(object, a, plan.mask, &plan.args)
			if errors.Is(err, records.ErrInvalid) {
				continue
			}
			if err != nil {
				return "", err
			}
			value := "o." + attr(a.Key)
			if t.defs.Objects[object].Fields[key].Type == "rich_text" {
				value = "(SELECT content FROM " + searchDocuments + " WHERE object_key=$1 AND field_key=" + addArg(&plan.args, key) + " AND record_id=o.id)"
			}
			value = guarded(guard, value)
			candidates = append(candidates, "("+strconv.Itoa(i)+","+value+")")
		}
	}
	if len(candidates) == 0 {
		return "", records.ErrInvalid
	}
	// Choose one readable value per row in the published order. A lateral
	// limit keeps the count and the page independent of matching field count.
	term := addArg(&plan.args, search)
	pos := "strpos(" + lowerQueryText("v") + "," + lowerQueryText(term) + ")"
	plan.tables += " CROSS JOIN LATERAL (SELECT v, " + pos + " AS pos, char_length(" + term + "::text) AS n" +
		" FROM (VALUES " + strings.Join(candidates, ",") + ") AS fields(priority,v)" +
		" WHERE " + pos + " > 0 ORDER BY priority LIMIT 1) hit"
	plan.searchSnippet = `json_build_object(
		'before', CASE WHEN hit.pos > 49 THEN '…' ELSE '' END || substr(hit.v,greatest(1,hit.pos-48),least(48,hit.pos-1)),
		'match', substr(hit.v,hit.pos,hit.n),
		'after', substr(hit.v,hit.pos+hit.n,48) || CASE WHEN char_length(hit.v) >= hit.pos+hit.n+48 THEN '…' ELSE '' END)`
	return t.readableTitle(object), nil
}
