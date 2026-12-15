package transfer

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/expressions"
)

// A v1 card widget queries the target object through a link back to the
// current card. The card supplies its own ID at read time. No record ID,
// personal preset or dashboard coordinates belong in the shared layout.
func (c *cardBuilder) analyticsGroup(item oldWidget) (cardGroup, string) {
	w := dashboardPlacement{ID: item.ID, Title: item.Title}
	decoder := json.NewDecoder(bytes.NewReader(item.Analytics))
	decoder.UseNumber()
	decoder.DisallowUnknownFields()
	if w.ID == "" || decoder.Decode(&w.Analytics) != nil {
		return cardGroup{}, "legacy_layout_analytics"
	}
	src := w.Analytics
	object := DestinationObject(src.ObjectKey)
	if !c.cat.HasRecordObject(object) || !c.cat.ObjectUse(object).Visible {
		return cardGroup{}, "legacy_layout_analytics"
	}
	group := layoutGroup("analytics", item.Title)
	group.HideTitle = item.HideTitle
	if src.Type == "activity" {
		// In a card the old activity widget rendered RecordFeed for the
		// current record, independently of dashboard activity queries.
		if object != c.object || src.RelationField != "" {
			return cardGroup{}, "legacy_layout_analytics_scope"
		}
		if len(src.Filters) != 0 || src.PresetID != "" {
			return cardGroup{}, "legacy_layout_analytics_filter"
		}
		group.Widget = "history"
		return group, ""
	}
	relation := c.analyticsLink(object, src.RelationField)
	if relation == "" {
		// V1 without a relation selected just the open record. An
		// unscoped query would incorrectly include every matching row.
		return cardGroup{}, "legacy_layout_analytics_scope"
	}
	widget, warning := c.dashboardWidget("", w, nil, true)
	if warning == "legacy_dashboard_filter" {
		return cardGroup{}, "legacy_layout_analytics_filter"
	}
	if widget == nil {
		return cardGroup{}, "legacy_layout_analytics"
	}
	if filter, ok := widget["filter"].(json.RawMessage); ok {
		// The filter already binds on its own. Check the extra depth,
		// node and byte budgets for the final conjunction. The nil UUID only
		// reserves the width of the browser's operand and is never published.
		scope := entityJSON(map[string]string{"op": "has", "field": relation, "value": uuid.Nil.String()})
		combined, err := expressions.RuleFilter([]json.RawMessage{filter, scope})
		if err != nil {
			return cardGroup{}, "legacy_layout_analytics_filter"
		}
		if _, err := expressions.Parse(combined, ""); err != nil {
			return cardGroup{}, "legacy_layout_analytics_filter"
		}
	}
	for _, key := range []string{"x", "y", "w", "h"} {
		delete(widget, key)
	}
	widget["relationField"] = relation
	group.Analytics = widget
	return group, warning
}

func (c *cardBuilder) analyticsLink(object, raw string) string {
	// List members are not necessarily owners. Performer and resource rows
	// share a destination object, so the link alone cannot separate them.
	if object == "TaskList" && raw == "owner" || object == "PlanningResource" {
		return ""
	}
	conditions := viewFilter{presentationBuilder: c.presentationBuilder, object: object}
	link := conditions.link(viewFieldKey(object, raw), c.object)
	id, err := c.cat.QueryLink(object, link)
	if err != nil {
		return ""
	}
	available := func(key string) bool {
		use := c.cat.AttributeUse(object, key)
		return use.Visible && use.Filterable
	}
	if !available(id.Key) {
		return ""
	}
	if strings.Contains(link, ":") {
		for _, attr := range c.cat.Attributes(object) {
			if attr.Field == id.Field && attr.Role == "type" && available(attr.Key) {
				return link
			}
		}
		return ""
	}
	return link
}
