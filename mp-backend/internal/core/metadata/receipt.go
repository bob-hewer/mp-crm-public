package metadata

import "mpcrm/internal/utils/jsonutil"

// A compiled field setting may use the full independent JSON value budget.
// Its receipt wraps it in Definitions, the objects map, an Object, its fields
// map, a Field and its settings map. Source files keep their normal limit.
const maxReceiptDepth = jsonutil.MaxDepth + 6

// DecodeDefinitions reads the applied definition recorded by this version of
// the engine. Unknown properties can change the meaning of existing rows, so
// opening a newer format must never silently discard them.
func DecodeDefinitions(data []byte) (Definitions, error) {
	var d Definitions
	doc, err := jsonutil.ParseObjectWithDepth(data, maxReceiptDepth)
	if err != nil {
		return d, err
	}
	err = decodeSource(doc, &d)
	return d, err
}

// DecodeExpressionDefinitions upgrades only the in-memory view used before
// migration. Schema comparisons still require the original receipt.
func DecodeExpressionDefinitions(data []byte) (Definitions, error) {
	var d Definitions
	doc, err := jsonutil.ParseObjectWithDepth(data, maxReceiptDepth)
	if err != nil {
		return d, err
	}
	objects, _ := doc["objects"].(document)
	for _, raw := range objects {
		obj, _ := raw.(document)
		NormalizeCreationSettings(obj)
	}
	policies, _ := doc["protection"].(document)
	for _, raw := range policies {
		policy, _ := raw.(document)
		normalizeCreationProtection(policy)
	}
	types, _ := doc["fieldTypes"].(document)
	for _, key := range []string{"relation", "relation_many", "parent", "parent_many"} {
		ft, _ := types[key].(document)
		settings, _ := ft["settings"].(document)
		renameCreation(settings, "allowCreate", "allowCreateRelation")
		delete(settings, "disabledCreateTargets")
	}
	err = decodeSource(doc, &d)
	return d, err
}
