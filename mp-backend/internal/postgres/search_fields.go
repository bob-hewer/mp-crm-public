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

// A phone may also be the object title. Both global passes must use
// the same predicate to avoid a duplicate content hit.
func (t *recordTx) globalTitleTerm(object string, q records.Search) string {
	if t.actor.KeyID == "" && t.defs.Objects[object].Fields[t.cat.TitleField(object)].Type == "phone" {
		return q.PhoneTerm()
	}
	return q.Search
}

func (t *recordTx) matchContent(object string, q records.Search, fields []string, plan *selection) (string, error) {
	_, titleHit, err := t.titleMatch(object, t.globalTitleTerm(object, q), plan)
	if err == nil {
		// A hidden or NULL title cannot suppress an authorized content match.
		plan.from += " AND " + titleHit + " IS NOT TRUE"
	} else if !errors.Is(err, records.ErrInvalid) {
		return "", err
	}
	var scalar, sources []string
	hasPhone := false
	for i, key := range fields {
		kind := t.defs.Objects[object].Fields[key].Type
		for _, a := range t.editorFields[object][key] {
			if a.Role != "value" {
				continue
			}
			guard, err := t.visibleAt(object, a, plan.mask, &plan.args)
			if errors.Is(err, records.ErrInvalid) {
				continue
			}
			if err != nil {
				return "", err
			}
			phone := kind == "phone" || kind == "multi_phone" || kind == "contact" || kind == "multi_contact"
			hasPhone = hasPhone || phone
			priority := strconv.Itoa(i)
			if t.defs.FieldTypes[kind].Collection {
				// Apply the value grant before expanding an array. A tuple's
				// label and kind are independent attributes, never search text.
				items := guarded(guard, "o."+attr(key))
				value := "element #>> '{}'"
				if kind == "multi_contact" {
					value = "element->>'value'"
				}
				sources = append(sources, "SELECT "+priority+","+value+","+strconv.FormatBool(phone)+",ord"+
					" FROM jsonb_array_elements("+items+") WITH ORDINALITY AS members(element,ord)")
				continue
			}
			value := "o." + attr(a.Key)
			if kind == "rich_text" {
				value = "(SELECT content FROM " + searchDocuments + " WHERE object_key=$1 AND field_key=" + addArg(&plan.args, key) + " AND record_id=o.id)"
			}
			scalar = append(scalar, "("+priority+","+guarded(guard, value)+","+strconv.FormatBool(phone)+",1)")
		}
	}
	if len(scalar) > 0 {
		sources = append(sources, "VALUES "+strings.Join(scalar, ","))
	}
	if len(sources) == 0 {
		return "", records.ErrInvalid
	}
	// Choose one readable value per row in field and member order. A lateral
	// limit keeps the count and the page independent of matching field count.
	term := addArg(&plan.args, q.Search)
	if normalized := q.PhoneTerm(); hasPhone && normalized != q.Search {
		// Recognize a mixed contact by its canonical value without consulting
		// its potentially hidden kind. Leave email and URL substrings literal.
		term = "(CASE WHEN phone AND v ~ '^[+][1-9][0-9]{1,14}$' THEN " + addArg(&plan.args, normalized) + "::text ELSE " + term + "::text END)"
	}
	pos := "strpos(" + lowerQueryText("v") + "," + lowerQueryText(term) + ")"
	plan.tables += " CROSS JOIN LATERAL (SELECT v, " + pos + " AS pos, char_length(" + term + "::text) AS n" +
		" FROM (" + strings.Join(sources, " UNION ALL ") + ") AS fields(priority,v,phone,ord)" +
		" WHERE " + pos + " > 0 ORDER BY priority, ord LIMIT 1) hit"
	plan.searchSnippet = `json_build_object(
		'before', CASE WHEN hit.pos > 49 THEN '…' ELSE '' END || substr(hit.v,greatest(1,hit.pos-48),least(48,hit.pos-1)),
		'match', substr(hit.v,hit.pos,hit.n),
		'after', substr(hit.v,hit.pos+hit.n,48) || CASE WHEN char_length(hit.v) >= hit.pos+hit.n+48 THEN '…' ELSE '' END)`
	return t.readableTitle(object), nil
}
